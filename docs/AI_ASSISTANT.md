# AI Assistant — provider abstraction & personalization

Two independent ideas: **(A)** the AI is a swappable provider, and **(B)** the mentor is
personalized to how *you* learn. Keep them separate so you can improve either without the other.

## A. Provider abstraction (cloud ⇄ local, one env var)

```ts
interface AIProvider {
  chat(messages, opts): AsyncIterable<Token>   // streaming
  embed(texts): Promise<number[][]>            // for recall / similarity
  capabilities: { contextWindow: number; tools: boolean; vision: boolean }
}
```

Concrete providers, all behind the same interface:

| Provider | Use | Config |
|----------|-----|--------|
| **Claude (Anthropic API)** | **Default.** Best hint quality out of the box. | `AI_PROVIDER=anthropic`, `ANTHROPIC_API_KEY=…`, `AI_MODEL=claude-…` |
| **Local (Ollama / llama.cpp)** | Privacy/cost; runs on a LAN machine (your PC) | `AI_PROVIDER=ollama`, `AI_ENDPOINT=http://pc.local:11434`, `AI_MODEL=qwen2.5-coder:14b` |
| **OpenAI-compatible** | Any hosted or local server exposing the OpenAI schema | `AI_PROVIDER=openai-compatible`, `AI_ENDPOINT=…` |

- **Routing & fallback:** the AI Gateway picks the active provider; if a local model is
  configured but unreachable (PC asleep), it falls back to the cloud provider automatically and
  flags the response as "answered by fallback."
- **Task-based model selection (optional):** cheap/fast model for classification & tagging,
  strong model for hints & content generation. Configurable per task type.
- **Cost & privacy controls:** token budgets per user/day; a "local-only" toggle for anything
  touching your private code if you don't want it leaving the LAN.

## B. The personalization model — "it knows how I think"

The mentor is only as good as the profile behind it. We build a structured **Learner Profile**,
continuously updated from your activity, and retrieve from it (RAG over pgvector) at hint time.

### What goes into the profile

- **Skill graph:** per-topic mastery (arrays, DP, graphs, segment trees, OS scheduling, TCP…),
  estimated with a lightweight Bayesian/ELO-style model updated on every solve/fail.
- **Mistake patterns:** recurring bug classes (off-by-one, wrong DP base case, TLE from bad
  complexity, missing edge cases) mined from wrong-attempt sequences.
- **Learning style signals:** do you improve more from analogies, from a nudge toward the right
  data structure, from a counterexample, or from a complexity hint? Inferred from which hint
  depths actually unblocked you before.
- **Authenticity signals:** the `authenticityScore` from Integrations — problems you likely
  peeked at are marked "seen, not earned" and prioritized for real revision.
- **Pace & retention:** spaced-repetition state per concept (next-review date, ease factor).

### Hint engine — hints, never spoilers

Hints are delivered at escalating **altitude**, and the engine starts as high as your profile
suggests you need:

```
L0  Reframe the problem in your words / clarify constraints
L1  Point at the relevant idea family ("this is a monotonic-stack shape")
L2  Nudge the data structure / invariant, no algorithm
L3  Outline the algorithm's skeleton, you fill the logic
L4  Pinpoint the exact bug in YOUR code (diff-aware)
L5  Full worked solution — gated, and logged as "solution revealed"
```

The mentor reads your current code and failing cases, so L4 is *"your DP misses `i==0`,"* not a
generic tip. Revealing L5 updates the profile (this problem now needs genuine revision later).

### Personalized suggestions & revisions

- **Next problems:** picks from your weak topics at the right difficulty (just above current
  rating on that topic), balancing breadth vs. depth, avoiding what you've genuinely mastered.
- **Revisions:** spaced-repetition queue seeded by low-authenticity solves, past L4/L5 reveals,
  and decaying mastery. Surfaces "you solved this by peeking 3 weeks ago — try it clean now."
- **Weekly review:** an AI-written summary of what improved, what's slipping, and a focused plan.

### Content & test generation

- Learning tracks and practice tests can be **AI-generated then human/reviewer-cached** so you're
  not paying tokens every view. Generated once → stored in `content/` → served statically →
  regenerated only when improved. See `docs/CYBERSEC_LABS.md` for the lab-generation variant.
- Generation prompts live in `packages/ai/prompts/` and are versioned so quality is reproducible.

## Guardrails

- The mentor **defaults to teaching, not solving** — the whole product thesis. Full solutions are
  always an explicit, logged unlock.
- All AI outputs that become learning content pass a lightweight self-check pass (facts,
  runnable code compiles) before caching.
- Nothing about your private code is sent to a cloud provider when `AI_PRIVACY=local-only`.
