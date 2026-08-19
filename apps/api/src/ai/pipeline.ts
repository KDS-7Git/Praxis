/**
 * The content pipeline — the contract every AI feature in Praxis runs under.
 *
 * ── Why this exists ─────────────────────────────────────────────────────────
 * Three features in this codebase are genuinely good at using a small local model, and they are
 * good in exactly the same way:
 *
 *   Ask the Library  retrieves real passages, then asks the model only to SUMMARISE them
 *                    (ai/ask.ts — and the answer carries citations you can click).
 *   Code exercises   take the model's reference solution, RUN it, and derive the expected
 *                    outputs from the run (ai/generation.ts genCodeExercise).
 *   Figures          take the model's TikZ, COMPILE it, and only a picture LaTeX accepted is
 *                    allowed near an article (ai/diagrams.ts).
 *
 * Each one converts an unverifiable claim ("this is true", "this is correct", "this renders") into
 * something a machine settles. That is the whole trick, and it is why those three features survive
 * a 7B model when the rest do not.
 *
 * Everywhere else, the model's word is final. A generated lesson is checked for being longer than
 * 120 characters. A generated reading list is checked for starting with `http`. An editorial and a
 * code review are checked for being non-empty strings. Those are transport checks wearing a quality
 * check's clothes: they establish that a model answered, never that the answer is right.
 *
 * The measurement that settles the argument, taken on this box against the configured model
 * (qwen2.5-coder:7b, three topics, 18 generated reading-list links):
 *
 *   5   hard 404          sqlite.org/btree.html, w3schools.com/sql/sql_btree.asp, two tcpdump.org
 *                         PDFs, a CMU course page
 *   3   fabricated video  youtube.com/watch?v=… — the watch page answers 200, and only the oEmbed
 *                         endpoint reveals the id does not exist, so an HTTP status check PASSES
 *                         all three
 *   1   unreachable       javatpoint.com — DNS/connection failure
 *   1   403               a Medium slug that does not resolve
 *   ────
 *   10 of 18 links dead or fictional, and every one of them was stored, shown as a curated
 *   resource, and embedded into the index Ask the Library cites from.
 *
 * ── The five stages ─────────────────────────────────────────────────────────
 * A pipeline is: GROUND → GENERATE → VERIFY → REPAIR (bounded) → DEGRADE.
 *
 *   GROUND    Assemble evidence from data we already trust — the user's own submissions, the
 *             embedded corpus, a problem catalogue, a compiler. This is what turns "recall a fact"
 *             into "summarise this text", which is the only prompt a 7B model reliably wins.
 *   GENERATE  One model call, given the grounding, constrained as tightly as the task allows.
 *   VERIFY    Deterministic proof. Not "did it answer" — "is this claim true". A verifier that
 *             cannot fail is not a verifier and should be deleted rather than kept for comfort.
 *   REPAIR    Hand the failure back as an instruction and regenerate, at most `repairRounds`
 *             times. Bounded because an unbounded repair loop is a latency bug with a good excuse.
 *   DEGRADE   When verification will not pass, return honest deterministic content that says what
 *             could not be established — never the unverified draft, and never an apology string
 *             where content was promised.
 *
 * ── What this buys beyond correctness ───────────────────────────────────────
 * Latency, which is the other half of the ask. A verified result is CACHEABLE in a way an
 * unverified one is not: cache an unchecked answer and you have preserved a mistake, so the
 * pragmatic response is to not cache at all, which is where this codebase started. Once the
 * output is proven, keying it by the hash of its grounded input is free — and on a local 7B at
 * ~21 tok/s the second request for the same editorial drops from ~30 s to a single SELECT.
 */
import { createHash } from 'node:crypto';
import { query } from '../db.js';
import { upsert } from '../dialect.js';
import { generate, getProvider, MODELS, EmptyResponseError, type ChatOpts } from './provider.js';
import { parseJSON } from './generation.js';

// ── Verdicts ────────────────────────────────────────────────────────────────

/**
 * The outcome of one deterministic check.
 *
 * The two failure modes are deliberately distinct, because they lead to different places:
 *   `repair`  the model can plausibly fix this if told what went wrong — regenerate with feedback.
 *   `reject`  no rewording will help (the topic has no sources, LaTeX is not installed, the
 *             provider is down). Go straight to DEGRADE and stop spending the user's time.
 *
 * A check may also REWRITE its input — `value` carries the corrected version. That is not a
 * loophole: it is how a check that can repair deterministically (drop the three dead links, strip
 * the sentence that gave the algorithm away) avoids paying for a model round trip to do the same
 * job worse.
 */
export interface Check<T = unknown> {
  ok: boolean;
  /** Feedback for the repair round. Written AS AN INSTRUCTION to the model, not as a log line. */
  repair?: string;
  /** Fatal — skip repair and degrade. */
  reject?: string;
  /** A deterministically corrected value, used in place of the original when present. */
  value?: T;
  /** One line for the provenance record and the stage log. */
  note?: string;
}

/** Passed, nothing changed. Typed `Check<never>` so it satisfies a `Verifier<T, …>` for any T. */
export const pass = (note?: string): Check<never> => ({ ok: true, note });
/** Passed, but the verifier corrected the value deterministically — use `value` from here on. */
export const fixed = <T>(value: T, note?: string): Check<T> => ({ ok: true, value, note });
/** Failed, and the model can plausibly fix it if told this. */
export const repair = (instruction: string, note?: string): Check<never> => ({ ok: false, repair: instruction, note });
/** Failed fatally — no rewording will help. Go straight to degrade. */
export const reject = (why: string, note?: string): Check<never> => ({ ok: false, reject: why, note });

/** What round a verifier is running in, so a check can be strict once and then relent. */
export interface CheckCtx {
  /** 0 on the first generation, 1 on the first repair, and so on. */
  round: number;
  /** True when this is the last round — no further repair will happen after this. */
  last: boolean;
}

/** A named verifier. Named because the name is what lands in `ai_provenance` and in the log. */
export interface Verifier<T, G> {
  name: string;
  /**
   * `g` is the grounding, so a check can compare the output against the evidence it was given.
   *
   * `ctx` exists for the checks where the right answer is "ask once, then accept and say so".
   * The lesson pipeline's code-execution check is the motivating case: a fenced example that does
   * not run is worth one repair round, but failing a whole lesson over it means a SQL fragment
   * misjudged as a program destroys good prose. On the last round such a check passes and records
   * that the code is UNVERIFIED, which is honest, rather than rejecting.
   */
  check: (value: T, g: G, ctx: CheckCtx) => Promise<Check<T>> | Check<T>;
}

// ── Spec ────────────────────────────────────────────────────────────────────

export interface PipelineSpec<G, T> {
  /** Stable id — the cache namespace and the provenance label. */
  id: string;
  /**
   * Revision. BUMP THIS whenever the prompt, the grounding or a verifier changes in a way that
   * would produce a different answer. Cached entries are keyed by it, so a bump retires them all;
   * forgetting to bump it is how a fix becomes invisible to everyone already cached.
   */
  rev: number;
  /** Deterministic evidence gathering. Runs before any model call, and its cost is on the clock. */
  ground: () => Promise<G>;
  /**
   * The cache identity of this request, derived from the GROUNDING rather than the raw prompt —
   * so two callers who phrase the same request differently still share an answer. Return null to
   * opt this run out of the cache (a deliberately varying result: a twist, a regenerated plan).
   */
  cacheKey?: (g: G) => string | null;
  /**
   * A cache key derivable WITHOUT grounding, checked before `ground` runs.
   *
   * Grounding normally runs first (see `runPipeline`), and that is usually right. It is wrong when
   * grounding is expensive and the caller's own arguments already determine the answer. The
   * editorial pipeline is the case that forced this: its key is (title, prompt, solution), all of
   * which the caller holds, while its grounding EXECUTES the reference solution in a Docker
   * sandbox. Measured, that made a cache hit cost 976 ms instead of the ~10 ms a cache hit should
   * cost — nearly all of it spent proving something the cached answer had already been built from.
   *
   * Only safe when the early key captures everything the answer depends on. If any part of the
   * grounding could change the right answer without changing the early key, use `cacheKey`
   * instead and pay for the grounding. When both are set, the early key wins on read and the
   * grounded key is what the result is written under, so a miss still stores against full
   * evidence — which means `earlyKey` and `cacheKey` MUST agree, and the assertion below is what
   * keeps a future edit honest about that.
   */
  earlyKey?: () => string | null;
  /** How long a cached answer stays fresh. Default: forever (content, not state). */
  cacheTtlMs?: number;
  /** Build the prompt. `feedback` is the previous round's repair instruction, absent on round 1. */
  prompt: (g: G, feedback?: string) => { system: string; user: string; opts?: ChatOpts };
  /** Turn raw model text into the value. Defaults to the trimmed string. */
  parse?: (raw: string, g: G) => T;
  /** The proof stage. Checks run IN ORDER and stop at the first failure. */
  verify: Verifier<T, G>[];
  /** How many times to regenerate with feedback. Default 1 — see the note on bounded repair. */
  repairRounds?: number;
  /**
   * Honest deterministic content for when verification will not pass. Returning null means
   * "there is nothing honest to say", and `run` then throws — which is the right outcome for a
   * background job (it records a failure) and for a caller with its own fallback.
   */
  degrade?: (g: G, reason: string) => T | null;
}

export interface StageLog { stage: string; ms: number; ok: boolean; note?: string }

export interface PipelineResult<T, G = unknown> {
  value: T;
  /**
   * The grounding this run was built from.
   *
   * Returned because the caller almost always needs it again: the code reviewer has to show the
   * test results whether or not the model answered, and re-deriving them would mean running the
   * learner's program a second time. Grounding is computed once, used by the prompt, the
   * verifiers, the degrade path AND the response.
   *
   * `undefined` on an `earlyKey` cache hit — the whole point of that path is that grounding never
   * ran. Typed honestly rather than cast, so a caller that needs the grounding is made to decide
   * what to do when there isn't any instead of dereferencing a lie at runtime.
   */
  ground: G | undefined;
  /** Which model actually produced it, or 'cache' / 'degraded'. */
  provider: string;
  model: string;
  cached: boolean;
  degraded: boolean;
  /** Model calls made. 0 on a cache hit; 2 means one repair round ran. */
  attempts: number;
  stages: StageLog[];
  /** Verifier outcomes, in order — the provenance record. */
  checks: { name: string; ok: boolean; note?: string }[];
  totalMs: number;
}

// ── Cache ───────────────────────────────────────────────────────────────────

export const sha = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 64);

/**
 * Read a cached payload.
 *
 * Every failure here is swallowed on purpose: a cache that cannot be read is a slow pipeline, not
 * a broken one, and the table may legitimately not exist yet (a deployment mid-migration, a unit
 * test with no database). The one thing it must never do is take a feature down.
 */
async function cacheGet<T>(pipeline: string, rev: number, key: string, model: string, ttlMs?: number): Promise<T | null> {
  try {
    const r = await query<{ payload: any; used_at: any }>(
      'select payload, used_at from ai_cache where pipeline=$1 and rev=$2 and cache_key=$3 and model=$4',
      [pipeline, rev, key, model]);
    const row = r.rows[0];
    if (!row) return null;
    if (ttlMs && Date.now() - new Date(row.used_at).getTime() > ttlMs) return null;
    // Fire-and-forget: the hit counter is diagnostics, and awaiting it would put a write on the
    // fast path this cache exists to keep fast.
    query('update ai_cache set hits=hits+1, used_at=now() where pipeline=$1 and rev=$2 and cache_key=$3 and model=$4',
      [pipeline, rev, key, model]).catch(() => {});
    const payload = typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload;
    return (payload?.v ?? null) as T | null;
  } catch { return null; }
}

async function cachePut(pipeline: string, rev: number, key: string, model: string, value: unknown): Promise<void> {
  try {
    await query(
      `insert into ai_cache (pipeline, rev, cache_key, model, payload) values ($1,$2,$3,$4,$5)
       ${upsert('pipeline, rev, cache_key, model', 'payload=excluded.payload, used_at=now()', 'payload=values(payload), used_at=now()')}`,
      [pipeline, rev, key, model, JSON.stringify({ v: value })]);
  } catch { /* see cacheGet */ }
}

/** Drop every cached answer for a pipeline — used by tests and by an operator after a model swap. */
export async function cacheClear(pipeline?: string): Promise<void> {
  await query(pipeline ? 'delete from ai_cache where pipeline=$1' : 'delete from ai_cache', pipeline ? [pipeline] : [])
    .catch(() => {});
}

// ── Provenance ──────────────────────────────────────────────────────────────

/**
 * Record what was PROVEN about a stored artefact.
 *
 * `resources.source='generated'` already says a machine wrote it. It cannot say whether anybody
 * checked — and a reader cannot tell a verified generated lesson from an unverified one, which
 * means the verified one gets no credit and the unverified one gets undeserved trust. One row per
 * artefact, naming the checks it passed, is what lets the UI say "6 links verified reachable"
 * instead of the shrug it says now.
 */
export async function recordProvenance(
  kind: string, refId: string | number, r: Pick<PipelineResult<unknown, unknown>, 'checks' | 'attempts' | 'degraded' | 'model'> & { pipeline: string; rev: number },
): Promise<void> {
  try {
    await query(
      `insert into ai_provenance (kind, ref_id, pipeline, rev, model, verified) values ($1,$2,$3,$4,$5,$6)
       ${upsert('kind, ref_id', 'pipeline=excluded.pipeline, rev=excluded.rev, model=excluded.model, verified=excluded.verified, created_at=now()',
        'pipeline=values(pipeline), rev=values(rev), model=values(model), verified=values(verified), created_at=now()')}`,
      [kind, String(refId).slice(0, 64), r.pipeline, r.rev, r.model.slice(0, 64),
        JSON.stringify({ checks: r.checks, attempts: r.attempts, degraded: r.degraded })]);
  } catch { /* provenance is a record, never a gate */ }
}

/** What was proven about one artefact, for the UI. Null when nothing was recorded. */
export async function getProvenance(kind: string, refId: string | number): Promise<
  { pipeline: string; rev: number; model: string; checks: { name: string; ok: boolean; note?: string }[]; degraded: boolean; at: string } | null> {
  try {
    const r = await query<{ pipeline: string; rev: number; model: string; verified: any; created_at: any }>(
      'select pipeline, rev, model, verified, created_at from ai_provenance where kind=$1 and ref_id=$2',
      [kind, String(refId)]);
    const row = r.rows[0];
    if (!row) return null;
    const v = typeof row.verified === 'string' ? JSON.parse(row.verified) : row.verified;
    return {
      pipeline: row.pipeline, rev: Number(row.rev), model: row.model,
      checks: Array.isArray(v?.checks) ? v.checks : [],
      degraded: Boolean(v?.degraded),
      at: new Date(row.created_at).toISOString(),
    };
  } catch { return null; }
}

// ── Runner ──────────────────────────────────────────────────────────────────

/** Thrown when verification failed and the spec offers nothing honest to return. */
export class PipelineFailed extends Error {
  constructor(public readonly pipeline: string, public readonly reason: string, public readonly stages: StageLog[]) {
    super(`${pipeline}: ${reason}`);
    this.name = 'PipelineFailed';
  }
}

const now = () => Date.now();

/**
 * Run a pipeline.
 *
 * The ordering here is load-bearing and worth stating plainly: GROUNDING RUNS BEFORE THE CACHE
 * LOOKUP. That looks backwards — grounding costs a database round trip and the cache is supposed
 * to avoid work — but the cache key is derived from the grounding, so there is no key to look up
 * until it has run. Deriving the key from the caller's arguments instead would be faster and
 * wrong: two callers asking about the same problem through different arguments would miss each
 * other, and worse, a cached answer would survive a change in the evidence it was built from.
 * Grounding is a handful of indexed selects; a model call is tens of seconds. This trade is not
 * close.
 */
export async function runPipeline<G, T>(spec: PipelineSpec<G, T>): Promise<PipelineResult<T, G>> {
  const t0 = now();
  const stages: StageLog[] = [];
  const checks: { name: string; ok: boolean; note?: string }[] = [];

  const stage = <R>(name: string, fn: () => Promise<R> | R) => {
    const s = now();
    const done = (ok: boolean, note?: string) => stages.push({ stage: name, ms: now() - s, ok, note });
    return Promise.resolve()
      .then(fn)
      .then((r) => { done(true); return r; })
      .catch((e) => { done(false, e instanceof Error ? e.message.slice(0, 160) : String(e)); throw e; });
  };

  // ── EARLY CACHE (opt-in; skips grounding entirely on a hit) ──
  const early = spec.earlyKey ? spec.earlyKey() : null;
  if (early) {
    // The model id normally comes from the prompt's opts, which needs the grounding we are trying
    // to avoid. MODELS.gen is the default every spec inherits when it does not override, and a
    // spec that DOES override must not use earlyKey with a different model — that would look up
    // the wrong row. Documented on `earlyKey`; cheap to get right, silent if got wrong, so the
    // write path below re-derives the real id and stores under it.
    const hit = await stage('cache-early', () => cacheGet<T>(spec.id, spec.rev, early, MODELS.gen, spec.cacheTtlMs));
    if (hit != null) {
      return {
        value: hit, ground: undefined, provider: 'cache', model: MODELS.gen,
        cached: true, degraded: false, attempts: 0, stages,
        checks: [{ name: 'cache', ok: true, note: 'served from ai_cache without grounding' }],
        totalMs: now() - t0,
      };
    }
  }

  // ── GROUND ──
  const g = await stage('ground', () => spec.ground());

  const key = spec.cacheKey ? spec.cacheKey(g) : early;
  const modelId = spec.prompt(g).opts?.model ?? MODELS.gen;

  // A spec that sets both must have them agree, or a write under one would never be read by the
  // other and the cache would silently never hit. Cheap to assert, impossible to notice otherwise.
  if (early && spec.cacheKey && key !== early) {
    console.warn(`[pipeline] ${spec.id}: earlyKey and cacheKey disagree — the cache will never hit. `
      + `earlyKey=${early.slice(0, 12)}… cacheKey=${String(key).slice(0, 12)}…`);
  }

  // ── CACHE ──
  if (key && key !== early) {
    const hit = await stage('cache', () => cacheGet<T>(spec.id, spec.rev, key, modelId, spec.cacheTtlMs));
    if (hit != null) {
      return {
        value: hit, ground: g, provider: 'cache', model: modelId, cached: true, degraded: false,
        attempts: 0, stages, checks: [{ name: 'cache', ok: true, note: 'served from ai_cache' }],
        totalMs: now() - t0,
      };
    }
  }

  const rounds = Math.max(0, spec.repairRounds ?? 1);
  const parse = spec.parse ?? ((raw: string) => raw.trim() as unknown as T);

  let feedback: string | undefined;
  let attempts = 0;
  let lastReason = 'the model produced nothing usable';

  for (let round = 0; round <= rounds; round++) {
    const label = round === 0 ? 'generate' : `repair-${round}`;
    let value: T;
    try {
      const p = spec.prompt(g, feedback);
      const raw = await stage(label, () => generate(p.system, p.user, p.opts));
      attempts++;
      value = parse(raw, g);
    } catch (e) {
      attempts++;
      // A transport failure is not a content failure. There is nothing to repair and no feedback
      // to give, so retrying the identical call is a way to spend the user's deadline twice —
      // `postJSON` in provider.ts has already retried the one class of blip worth retrying.
      lastReason = e instanceof EmptyResponseError
        ? 'the model returned an empty response'
        : (e instanceof Error ? e.message : String(e));
      break;
    }

    // ── VERIFY ──
    let failed: Check<T> | null = null;
    for (const v of spec.verify) {
      const c = await stage(`verify:${v.name}`, () => v.check(value, g, { round, last: round >= rounds }));
      checks.push({ name: v.name, ok: c.ok, note: c.note });
      if (c.value !== undefined) value = c.value;   // a deterministic correction
      if (!c.ok) { failed = c; break; }
    }

    if (!failed) {
      if (key) await cachePut(spec.id, spec.rev, key, modelId, value);
      return {
        value, ground: g, provider: getProvider().id, model: modelId, cached: false, degraded: false,
        attempts, stages, checks, totalMs: now() - t0,
      };
    }

    lastReason = failed.reject ?? failed.repair ?? 'verification failed';
    if (failed.reject) break;                 // fatal — repair cannot help
    feedback = failed.repair;                  // round N+1 is told exactly what to fix
  }

  // ── DEGRADE ──
  const fallback = spec.degrade ? spec.degrade(g, lastReason) : null;
  if (fallback != null) {
    stages.push({ stage: 'degrade', ms: 0, ok: true, note: lastReason.slice(0, 160) });
    return {
      value: fallback, ground: g, provider: 'degraded', model: modelId, cached: false, degraded: true,
      attempts, stages, checks, totalMs: now() - t0,
    };
  }
  throw new PipelineFailed(spec.id, lastReason, stages);
}

// ── Shared parsers ──────────────────────────────────────────────────────────

/** JSON parse via the tolerant reader in generation.ts, typed for a spec's `parse`. */
export const jsonParser = <T>() => (raw: string): T => parseJSON<T>(raw);

// ── Shared verifiers ────────────────────────────────────────────────────────

/**
 * Minimum length. Kept as a NAMED verifier rather than an inline `if` so it shows up in the
 * provenance record — "this lesson passed length and nothing else" is exactly the fact a reader
 * deciding whether to trust it needs, and an inline check is invisible.
 */
export const minLength = <G>(chars: number, what = 'output'): Verifier<string, G> => ({
  name: 'length',
  check: (v) => (v.length >= chars
    ? pass(`${v.length} chars`)
    : repair(`Your ${what} was only ${v.length} characters — far too short. Write the full thing, not a summary of it.`,
      `${v.length} < ${chars}`)),
});

/** Required markdown headings, by exact text or regex. */
export const hasSections = <G>(required: (string | RegExp)[]): Verifier<string, G> => ({
  name: 'sections',
  check: (v) => {
    const missing = required.filter((r) => (typeof r === 'string' ? !v.includes(r) : !r.test(v)));
    return missing.length
      ? repair(`Your answer is missing these required sections: ${missing.map(String).join(', ')}. Include every one, spelled exactly as given.`,
        `missing ${missing.length}`)
      : pass(`${required.length} sections present`);
  },
});

/**
 * The output must not contain phrases the prompt forbade.
 *
 * Prompts lose — that lesson is already written down twice in this codebase, at
 * `stripSolutionHints` in generation.ts ("the rule above is a prompt, and prompts lose") and at
 * the interviewer's technique guard. This is the reusable version. `fix` lets a caller scrub
 * deterministically instead of paying for a repair round, which is strictly better when the
 * offending text is separable from the good text.
 */
export const forbids = <G>(name: string, pattern: RegExp, instruction: string, fix?: (v: string) => string): Verifier<string, G> => ({
  name,
  check: (v) => {
    if (!pattern.test(v)) return pass('clean');
    if (fix) {
      const cleaned = fix(v);
      // A scrub that removed everything has not fixed the output, it has destroyed it.
      if (cleaned.trim().length >= v.trim().length * 0.5) return fixed(cleaned, 'scrubbed deterministically');
    }
    return repair(instruction, 'matched forbidden pattern');
  },
});
