# AI Assistant — the provider abstraction and the surfaces built on it

Two independent ideas, kept separate so either can change alone: **(A)** the model is a swappable
provider resolved at call time, and **(B)** every surface above it picks its own **failure policy** —
what the user sees when the model does not answer. (B) is the part that has caused real bugs here,
so it is documented in as much detail as (A).

## A. Provider abstraction

```ts
interface AIProvider {
  readonly id: string;
  chat(messages: ChatMessage[], opts?: ChatOpts): Promise<string>;
}
```

One method, and deliberately so. It is **not** streaming: every surface renders a finished answer,
so tokens would be plumbed through the whole stack for no visible gain. It has **no** `embed()`:
embeddings are batched, cached and stored, which is a different shape, so they live in
`src/ai/embeddings.ts` (`upsertEmbedding`, `semanticSearch`, `backfillEmbeddings`) against the DB's
vector column instead of on this interface.

| Provider | `id` | Use | Config |
|---|---|---|---|
| **Heuristic** | `heuristic` | **The default.** Offline deterministic stub, no network, no key. | none |
| **Ollama** | `ollama` | Local models on your own box; privacy and zero marginal cost. | `AI_PROVIDER=ollama`, `AI_ENDPOINT=http://localhost:11434`, `AI_MODEL=qwen2.5-coder:7b` |
| **Anthropic** | `anthropic` | Best quality; the only cloud provider, and the only one that spends money. | `AI_PROVIDER=anthropic`, `ANTHROPIC_API_KEY=…`, `AI_MODEL=claude-…` |
| **OpenAI-compatible** | `openai-compatible` | Any server exposing the OpenAI chat schema (vLLM, LM Studio, a stub). | `AI_PROVIDER=openai-compatible`, `AI_ENDPOINT=…` |

`heuristic` being the default matters: a fresh checkout has no AI, and every surface must say so
rather than looking broken. Anything that reads `provider === 'heuristic'` knows no model is
configured and can name that as the reason.

### Resolution order, and why a request can get a provider it did not ask for

    app_settings override  →  .env  →  gating  →  heuristic

Settings written in the UI (`aiProvider` / `aiModel` / `aiEndpoint`) win over `.env`; empty string
means "inherit the env". Two gates then demote the result:

- `AI_PRIVACY=local-only` + `anthropic` → demoted. A contradictory config resolves in favour of
  privacy, never in favour of the cloud.
- `anthropic` with no `ANTHROPIC_API_KEY` → demoted. The provider is selected but unusable.

So the provider that runs is not always the provider that was configured, and a surface that
reports only one of the two cannot explain itself. `GET /api/ai/status` returns **both** —
`configuredProvider` (what was asked for), `provider` (what will actually run), `source`
(`settings` or `env`), `keyConfigured`, `privacy`, and the daily budget counters.

### Model tiers

`MODELS` resolves three tiers, each override-then-env, so one knob does not have to serve every job:

| Tier | For |
|---|---|
| `MODELS.chat` | Conversational: chat, mentor hints, interviewer turns, Ask, Explain-Back |
| `MODELS.gen` | Heavy background generation: lessons, labs, quizzes |
| `MODELS.fast` | Tiny calls: classification, tagging, one-line notes |

### Deadlines

`AI_CHAT_TIMEOUT_MS` (default 240 s) bounds anything with a person watching a spinner.
`AI_GEN_TIMEOUT_MS` (default 300 s) bounds background generation. They are separate on purpose: an
interactive turn left on the generation budget is indistinguishable from a hang.

The chat deadline was 90 s until a grounded Ask answer outgrew it. A complete answer is ~1000
tokens; a local 9B larger than VRAM runs at ~21 tok/s, so generation alone is ~47 s — measured 62 s
warm, 71 s cold, and 92 s with a background sync running, which tripped the old ceiling and surfaced
as *"The AI is momentarily unavailable"* on a provider that was working fine. Treat this as the
point where you declare a provider wedged, not as the latency you expect.

### Cost guard

`AI_DAILY_TOKEN_BUDGET` caps **cloud** usage only, counted from estimated tokens. Once it is hit,
paid calls stop; local providers are unaffected. Callers surface the exhausted budget as its own
distinguishable outcome rather than as a generic failure, because the fix is a different one
(raise the budget, or switch to a local model).

## B. Failure policy — the part that keeps biting

Every AI surface must answer one question: **when the model does not answer, what does the user
see?** There is no single right answer, so there are three policies, and picking the wrong one is
this codebase's signature bug class — *an error path that renders as success*.

### `EmptyResponseError` — the failure that looks like an answer

A provider connects, returns 200, and produces no usable text. Not hypothetical: a reasoning model
(Qwen3, DeepSeek-R1, gpt-oss…) served by Ollama splits output into `message.thinking` and
`message.content`, and `num_predict` caps the two *together*. At the caps these features use
(mentor 400, interviewer 220) the think block consumed the whole budget and `content` came back
`""` — a 200 OK carrying nothing. Because that was not an exception, callers treated it as a
successful answer and rendered an empty bubble: the "the mentor freezes / says nothing" report.

Three layers now stand between that model and a blank bubble, in order:

1. **Prevent it.** `think: false` is sent to Ollama unconditionally — safe on non-reasoning models
   too. `AI_THINKING=true` re-enables reasoning for an operator running a big model with generous
   caps.
2. **Salvage it.** If `content` is empty but a trace is present, the trace is returned *as the
   answer* (with a `console.warn` naming `done_reason`). Imperfect prose that is on-topic beats
   nothing. OpenAI-compatible servers hit the same trap via `reasoning_content` and are salvaged
   the same way.
3. **Name it.** Only when both are empty does `EmptyResponseError` throw, carrying the provider id
   and the provider's own `done_reason` / `finish_reason` / `stop_reason`. It is a *named* error so
   the three policies below can each handle it deliberately rather than seeing a generic throw.

### The three policies

| Policy | Helper | Used by | On failure |
|---|---|---|---|
| **Degrade** | `chatWithFallback()` | Mentor hints and follow-ups, Ask the Library | Returns a canned heuristic sentence plus `fellBack: true`. A generic nudge beats a dead page. |
| **Throw** | `generate()` | Lesson/lab/quiz generation, review, Explain-Back, interview, roadmap, diagrams | Throws, so the job records *why* it failed and can be retried. Never a fabricated lesson. |
| **Report** | direct `getProvider().chat()` | **Chat** | Returns a distinguishable status and reason; nothing is persisted as an answer. |

Degrade is correct exactly when the output is **transient**. It is wrong when the output is
**persisted**, and that is the whole reason chat has its own policy: a canned apology written into
`chat_messages` as `role='assistant'` is indistinguishable from a real answer the moment the page
reloads. That is the same bug class as an empty bubble, except durable.

### Rejected content is not a broken server

Under the **Throw** policy the job records why it failed — but "the model wrote an unusable quiz"
and "MySQL refused the insert" are different failures with different remedies, and a caller cannot
tell them apart from a message string. `ai/generation.ts` exports a typed pair, mirroring the lab
generator's:

| Error | Means | Shown as |
|---|---|---|
| `GenRejected` | the content came back and did not pass screening | `rejected`, with a sentence the user can act on |
| `GenInfra` | the provider, DB, or toolchain failed | `error`, retryable |

`classifyGenError()` branches on the error **type**, never on substrings of a message. Sniffing for
`/duplicate|unique/i` misfiled any infrastructure error whose text happened to contain those words,
so a genuine content rejection got reported as a broken server and a raw MySQL or JS message leaked
into the UI. Two consequences of the same principle:

- **Re-generating a quiz on an existing topic is not an error.** `uniqueTitle()` picks a
  non-colliding title, with a conflict-tolerant insert (`upsertNothing`) as the backstop for the
  read-then-write race that a check-then-insert cannot close.
- **A run that inserted nothing says so.** Resources and practice report
  `inserted` / `duplicate` / `unusable` counts and raise `GenRejected` on a zero-insert, instead of
  being visually identical to a run that added six items.

## C. Chat — the general-purpose surface

`#/chat`, and `#/chat/<id>` for a saved thread. The one AI surface not grounded in a problem or a
lesson: free-form conversation with whatever provider is configured, with history saved server-side
so a thread survives a reload and is bookmarkable.

- **Context window:** the last 20 turns *and* at most 24 000 characters, oldest dropped first,
  whole turns only. Bounded twice because either bound alone lets a long thread grow past the
  model's real window and get silently truncated by the backend — which reads to the user as the
  assistant forgetting the start of the conversation.
- **Titles:** derived from the first user turn (markdown stripped, 60 chars), and only while the
  title is still the placeholder, so a thread you renamed is never retitled under you.
- **Ownership:** every read and write is scoped by `user_id`, and a thread you do not own is
  **404, not 403** — whether id 12 exists is itself information about someone else's account.

### The never-fabricate-a-reply contract

A failed turn returns **HTTP 200** with `status !== 'ok'`. That is not sloppiness — the user's
question *was* saved, and the client needs the transcript back in order to render it next to the
reason the reply is missing. Statuses: `ok`, `no-provider`, `budget`, `empty`, `failed`,
`nothing-to-retry`; each carries a human-readable `error` naming the fault and the fix.

No assistant row is ever written on failure. The consequences are visible in the UI:

- A turn that just failed shows a **red banner** with the provider's own reason, plus Retry.
- A question found unanswered **on load** shows an **amber banner** — the failure happened in an
  earlier session and its reason is gone, but the gap is real and must not read as a reply still
  in flight.
- Neither is ever an assistant bubble.

### Retry re-answers; it does not re-ask

`POST /api/chat/conversations/:id/retry` takes **no body**. The naive client-side retry re-posts
the message text, which appends a second identical user turn for a failure that was never the
user's — a transcript showing you asking twice. Instead the stored trailing user row is
re-answered in place, and both first attempt and retry go through the same internal
`answerTurn()`, so the two cannot drift. A retry with nothing pending returns
`nothing-to-retry` rather than asking the model the same question again.

Because that endpoint takes no body, an empty JSON POST is parsed as `{}` at the server's content
parser instead of being rejected with a message about content types — so each route's own
validation reports the actual fault.

## D. Personalization

The **Learner Profile** (`GET /api/mentor/profile`) is computed from SQL aggregates, not retrieval:
per-topic mastery from the `mastery` table (canonicalised, since historical rows may hold raw
tags), distinct solved count, Codeforces rating, revisions due from `srs_state`, and untagged
stats. Embeddings (`semanticSearch`) power **Ask the Library** and the content search route, not
the hint path.

### Hint ladder — hints, never spoilers

```
L0  Reframe the problem / clarify constraints
L1  Point at the idea family ("this is a monotonic-stack shape")
L2  Nudge the data structure or invariant, no algorithm
L3  Outline the algorithm's skeleton, you fill the logic
L4  Pinpoint the exact bug in YOUR code
L5  Full worked solution — gated, and logged as revealed
```

Low rungs are sanitized so a leaked solution cannot ride along in an L0 answer, and a problem the
user has already solved is treated differently from one still open. Hints are **not** saved unless
you explicitly save them (`POST /api/mentor/history`).

### Suggestions, revisions, decay

- **Suggestions** pick from weak topics just above your current rating on that topic, drawn from
  *your* connected platforms — not a hardcoded one.
- **Revisions** are an SRS queue seeded by decaying mastery and past reveals.
- **Decay** (`GET /api/decay`) ranks canonical topics by what you are quietly losing.
  `GET /api/coverage/decay` returns the full report (scores plus reasons) rather than the feed slice.

Two counting rules make those rankings mean what they say, and both were once wrong in ways that
were invisible from the UI:

- **Canonicalise before you count, not after.** Raw platform tags are folded to canonical slugs
  *inside* the SQL, with both the `group by` and the `row_number()` partition keyed on the canonical
  slug. Summing per-raw-tag aggregates afterwards inflated solved counts and widened the recent
  window, because one submission tagged `dp` and `dynamic-programming` counted twice. Tags that
  reach the aggregate with no mapping are logged, not dropped.
- **Keep the untagged rows.** `D.jsonArrayLeftJoin()` preserves rows whose tag array is empty, and
  callers bucket them under an explicit `UNTAGGED_TAG`. The inner-join form silently removed a
  submission from every tag-based aggregate the moment its problem had no tags, hiding roughly 73%
  of history — all of AtCoder, most of LeetCode — from the weakness and decay engines. A gap you can
  see is worth far more than one that is merely absent.

Decay is also the one caller that deliberately bypasses the pinned text collation, via `exactText()`
(`cast(… as binary)`): the pinned collation is case-insensitive, so it would match `'Math'` and
`'math'` to two different mapping rows and double every count.

### The daily plan's `skills` field, and two kinds of roadmap

The daily plan (`GET /api/plan`) carries an **additive** `skills` field next to its existing
composition: `{focused: string[], items: [{domain, id, slug, title, trackSlug, trackTitle,
done}]}`. For **today**, items are the lessons completed today per focused skill domain — they
stay visible as done, because an item must never vanish the moment it is finished — topped up
with the next incomplete lessons up to that domain's pace, capped at 12. For a **past** date,
items are the lessons actually completed that day: observed history, never a reconstruction.
`done` is server-observed from `lesson_progress`; skill items have no tick keys, so the client
cannot assert a completion the server did not see.

Those items come from the **skill roadmaps** (`/api/skillmap`, engine in `learn/skillmap.ts`),
and it is worth being precise about how they differ from the **DSA coverage roadmap**:

- **Skill roadmaps** are curriculum-driven: computed live from tracks/lessons/quizzes/exercises/
  labs progress on every request, never persisted. The only stored state is the focus choice —
  one `plans` row with kind=`skillfocus`, holding per-domain pace — so `plans.kind` is now
  month | week | day | skillfocus. No model call is involved anywhere: the roadmap is arithmetic
  over the curriculum, so it behaves identically under `AI_PROVIDER=heuristic`.
- **The DSA coverage roadmap** stays what it was: the coverage-driven month→week→day plan built
  from solved-problem tag coverage, with persisted, tickable plan items (the `generate()` /
  Throw-policy "roadmap" caller in the table above belongs to this side).

The two coexist as tabs on `#/roadmap` (**DSA & CP** | **All skills**), and the daily plan shows
both lanes: the DSA lane is plan-and-tick, the skill lane is observe-only.

### Toggle-gated features

`aiAskLibrary` and `aiExplainBack` are off by default and gated in Settings so token spend is
opt-in. When off, the routes answer **403 with a reason naming the toggle**, and the client hides
their UI via `GET /api/ai/features`.

## Guardrails

- The mentor **defaults to teaching, not solving**. L5 is an explicit, logged unlock.
- Prompts are never echoed back to the client — they may embed the private solution brief.
- Nothing reaches a cloud provider when `AI_PRIVACY=local-only`; the gate demotes the provider
  rather than trusting each caller to check.
- Generated content that becomes durable (lessons, labs, quizzes) fails loudly rather than being
  stored half-formed.
