/**
 * The multiple-choice pipeline.
 *
 * ── The problem ─────────────────────────────────────────────────────────────
 * A generated MCQ reaches the database having been checked for SHAPE only: prompt is a string,
 * 2–6 options, answer index in range. Nobody has ever checked that the marked option is the right
 * answer. The key is then treated as ground truth by `practice/service.ts` and `learn/service.ts`,
 * so a wrong key does not just produce a bad question — it marks a learner's correct answer wrong
 * and feeds that into mastery, decay and tomorrow's plan.
 *
 * ── Measured, on live generation ────────────────────────────────────────────
 * Four batches of six questions through the existing prompt, against the configured model:
 *
 *   24 questions
 *    3 with a key that is wrong or unanswerable  (12.5%)
 *    1 batch gameable by "pick the longest option" — 67% vs the 29.6% measured across the
 *      865 hand-authored questions in content/practice/
 *
 * The three, adjudicated by hand:
 *
 *   "At which isolation level does phantom reads occur?"           marked Read Uncommitted.
 *       Phantoms occur at Read Uncommitted, Read Committed AND Repeatable Read. Three of the
 *       four options are correct; the question has no answer.
 *   "Which isolation level allows dirty reads but prevents         marked Repeatable Read.
 *    non-repeatable and phantom reads?"
 *       Repeatable Read does not allow dirty reads. No ANSI level does what is described.
 *   "Which condition ensures that resources are not held           marked Circular Wait.
 *    indefinitely?"
 *       That is No Preemption. Circular Wait is about a cycle in the wait-for graph.
 *
 * All three were caught. None of the flags in that run was a false positive.
 *
 * ── How the key gets checked ────────────────────────────────────────────────
 * By answering the questions again, cold. The second call sees the prompt and the options and
 * NOTHING else — no marked answer, no explanation — so it cannot copy the first. Where the two
 * disagree, the question is set aside.
 *
 * This is a consistency check, not an oracle: same model, correlated errors. Two consequences are
 * built into how the result is used. A disagreement DROPS one question rather than failing the
 * batch, because the cost of losing a good hard question is small and the cost of shipping a
 * mis-keyed one is not. And a batch-wide pattern of disagreements exactly one position from the
 * key is treated differently from scattered ones — that is an indexing bug, and it is repairable.
 */
import { createHash } from 'node:crypto';
import { query } from '../../db.js';
import { upsertNothing } from '../../dialect.js';
import { runPipeline, pass, fixed, repair, reject, recordProvenance, type Verifier } from '../pipeline.js';
import { generate, MODELS } from '../provider.js';
import { parseJSON } from '../generation.js';
import { config } from '../../config.js';
import { diffBand, diffBrief, type DiffBand } from '../difficulty.js';
import {
  structuralIssues, longestAnswerRate, resolvePrompt, reconcile, summariseMcq, type MCQ,
} from '../verify/mcq.js';

interface Ground {
  domain: string;
  topic: string;
  diff: DiffBand;
  want: number;
  /** Prompts already in the bank for this domain, normalised — the do-not-repeat list. */
  knownPrompts: Set<string>;
  sample: string[];
}

/** Below this many surviving questions a batch is not worth storing. */
const MIN_KEEP = 3;
/** Ask for more than we need: the key check removes some. Measured loss ≈ 1 in 8. */
const OVER_ASK = 2;

const md5 = (s: string) => createHash('md5').update(s).digest('hex');
const normPrompt = (s: string) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// ── Grounding ───────────────────────────────────────────────────────────────

async function ground(domain: string, topic: string, difficulty: unknown, want: number): Promise<Ground> {
  const r = await query<{ prompt: string }>(
    'select prompt from practice_questions where domain=$1 order by id desc limit 200', [domain],
  ).catch(() => ({ rows: [] as { prompt: string }[] }));
  const knownPrompts = new Set(r.rows.map((x) => normPrompt(x.prompt)));
  // A handful of real examples from the bank, so the model matches the house style rather than
  // inventing one. Cheap grounding: it costs a few hundred tokens and it is the difference
  // between "write six questions" and "write six more like these".
  const sample = r.rows.slice(0, 4).map((x) => x.prompt);
  return { domain, topic, diff: diffBand(difficulty), want, knownPrompts, sample };
}

// ── Verifiers ───────────────────────────────────────────────────────────────

/** The shape gate, same contract as `validQuestions` but reporting per-question rather than
 *  failing the batch on the first bad row. */
const shapeCheck: Verifier<MCQ[], Ground> = {
  name: 'shape',
  check: (qs) => {
    if (!Array.isArray(qs) || !qs.length) return reject('the model returned no questions');
    const good = qs.filter((q) =>
      q && typeof q.prompt === 'string' && q.prompt.trim().length > 8
      && Array.isArray(q.options) && q.options.length >= 2 && q.options.length <= 6
      && Number.isInteger(q.answer) && q.answer >= 0 && q.answer < q.options.length);
    if (!good.length) return repair('None of your questions were usable. Each needs a prompt, 2-6 options, and "answer" as the 0-based index of the correct option.');
    return fixed(good.map((q) => ({
      prompt: q.prompt.trim(),
      options: q.options.map((o) => String(o).trim()),
      answer: q.answer,
      explain: typeof q.explain === 'string' ? q.explain.trim() : undefined,
    })), `${good.length} of ${qs.length} well-formed`);
  },
};

/** Defects no subject-matter knowledge is needed to see. Free, so it runs before the model call. */
const structureCheck: Verifier<MCQ[], Ground> = {
  name: 'structure',
  check: (qs) => {
    const issues = structuralIssues(qs);
    if (!issues.length) return pass(`${qs.length} questions, structurally clean`);
    const bad = new Set(issues.map((i) => i.index));
    const kept = qs.filter((_, i) => !bad.has(i));
    if (kept.length >= MIN_KEEP) return fixed(kept, summariseMcq(issues, qs.length));
    return repair(
      `These questions are malformed:\n${issues.slice(0, 6).map((i) => `  Q${i.index + 1}: ${i.kind} — ${i.detail}`).join('\n')}\n`
      + `Rewrite them. Every option must be distinct and specific; never use "none of the above"; `
      + `the explanation must justify the option you marked correct.`,
      summariseMcq(issues, qs.length));
  },
};

/** Duplicates against the bank — the same dedup key the storage layer uses, applied early. */
const dedupeCheck: Verifier<MCQ[], Ground> = {
  name: 'dedupe',
  check: (qs, g) => {
    const fresh = qs.filter((q) => !g.knownPrompts.has(normPrompt(q.prompt)));
    if (fresh.length >= MIN_KEEP) return fixed(fresh, `${fresh.length} new of ${qs.length}`);
    if (!fresh.length) {
      return repair(`Every question you wrote is already in the bank. Ask about different aspects of "${g.topic}" — a different mechanism, a different failure mode, a different trade-off.`,
        'all duplicates');
    }
    return fixed(fresh, `${fresh.length} new of ${qs.length}`);
  },
};

/**
 * The "pick the longest" tell. A batch statistic, judged against the 29.6% measured on the
 * hand-authored corpus — see verify/mcq.ts.
 */
const balanceCheck: Verifier<MCQ[], Ground> = {
  name: 'balance',
  check: (qs) => {
    const { rate, n, gameable } = longestAnswerRate(qs);
    const note = `longest-is-correct ${Math.round(rate * 100)}% (n=${n})`;
    if (!gameable) return pass(note);
    return repair(
      `${Math.round(rate * 100)}% of your questions have the correct answer as the longest option, so the quiz `
      + `can be passed without reading it. Rewrite so every option is a similar length: move the detail out of `
      + `the correct answer into "explain", and make each wrong option a specific, equally-worded misconception.`,
      note);
  },
};

/**
 * The key check. The only stage here that costs a model call.
 *
 * Failure is contained: a disputed question is dropped, not repaired, because the second opinion
 * is not authoritative enough to direct a rewrite. The exception is the off-by-one pattern, which
 * is a mechanical bug with a mechanical fix and IS worth a repair round.
 */
const keyCheck: Verifier<MCQ[], Ground> = {
  name: 'answer-key',
  check: async (qs) => {
    const p = resolvePrompt(qs);
    let answers: { q: number; choice: number; confident?: boolean }[];
    try {
      const raw = await generate(p.system, p.user, {
        json: true,
        // Low temperature: this is a recall task, not a creative one, and a second opinion that
        // varies run to run is not a second opinion.
        temperature: 0.1,
        maxTokens: 100 + qs.length * 40,
        // The re-solve deliberately uses the FAST role, not the generation model. It is a
        // short constrained answer, it is the only stage a user waits on twice, and MODELS.fast
        // existed in the registry with no caller until now.
        model: MODELS.fast,
        timeoutMs: config.ai.chatTimeoutMs,
      });
      answers = parseJSON<{ answers: typeof answers }>(raw).answers ?? [];
    } catch (e) {
      // The check could not run. That is NOT a pass — but it is also not the questions' fault,
      // and failing the batch would make quiz generation depend on two model calls succeeding
      // where it used to depend on one. Let it through, and say in the provenance that the key
      // was never checked, so nothing downstream can claim it was.
      return pass(`key check unavailable (${e instanceof Error ? e.message.slice(0, 60) : e}) — keys are UNVERIFIED`);
    }

    const { issues, agreed, scored, offByOne } = reconcile(qs, answers);
    const note = `independent re-solve agreed on ${agreed}/${scored}`;

    if (offByOne) {
      return repair(
        `Your "answer" indices are shifted — an independent solve disagreed with almost every one by exactly `
        + `one position. "answer" is the ZERO-BASED index into your own "options" array: the first option is 0. `
        + `Re-check every question against its own options.`,
        `${note}, off-by-one shift`);
    }
    if (!issues.length) return pass(note);

    const disputed = new Set(issues.map((i) => i.index));
    const kept = qs.filter((_, i) => !disputed.has(i));
    if (kept.length >= MIN_KEEP) {
      return fixed(kept, `${note}; dropped ${disputed.size} disputed`);
    }
    return repair(
      `An independent solve disagreed with your marked answer on most of these:\n`
      + issues.slice(0, 5).map((i) => `  Q${i.index + 1}: ${i.detail}\n     ${qs[i.index].prompt.slice(0, 120)}`).join('\n')
      + `\nEither the key is wrong or the question has more than one correct option. Write questions with exactly `
      + `one defensible answer, and double-check each key.`,
      note);
  },
};

// ── Prompting ───────────────────────────────────────────────────────────────

const MCQ_BALANCE_RULE =
  'CRITICAL: all options must be similar in length and equally specific. The correct answer must NOT be the '
  + 'longest or most detailed option — that is a dead giveaway. Keep every option concise and put the reasoning '
  + 'in "explain". Each wrong option must be a specific, plausible misconception a learner could actually hold '
  + '(a reversed definition, a subtly wrong value/term, an adjacent concept), never a throwaway like "none of '
  + 'the above" or a one-word answer. Vary which option is correct. '
  + 'EXACTLY ONE option must be defensibly correct — if two options are both true under a reasonable reading, '
  + 'the question is broken. Re-read your own options before setting "answer".';

function buildPrompt(g: Ground, feedback?: string) {
  const house = g.sample.length
    ? `\n\nHouse style — questions already in this bank:\n${g.sample.map((s) => `  • ${s}`).join('\n')}`
    : '';
  return {
    system: `You write practice MCQs that build real understanding for ${g.domain}.\n`
      + `${diffBrief('question', g.diff)}\n${MCQ_BALANCE_RULE}`,
    user: `Create ${g.want + OVER_ASK} practice questions on "${g.topic}".`
      + house
      + `\n\nJSON: {"questions":[{"prompt":"...","options":["a","b","c","d"],"answer":<0-based index of the correct option>,"explain":"why that option is right"}]}`
      + (feedback ? `\n\nYour previous attempt was rejected. ${feedback}` : ''),
    opts: { json: true as const, maxTokens: 4000, model: MODELS.gen },
  };
}

// ── The pipeline ────────────────────────────────────────────────────────────

export interface QuizRunResult {
  questions: MCQ[];
  inserted: number;
  duplicate: number;
  /** Questions the model wrote that did not survive verification. */
  rejected: number;
  checks: { name: string; ok: boolean; note?: string }[];
  keysVerified: boolean;
  ms: number;
}

async function runQuizPipeline(opts: {
  domain: string; topic: string; difficulty?: string; count?: number;
}): Promise<{ result: Awaited<ReturnType<typeof runPipeline<Ground, MCQ[]>>>; produced: number }> {
  const want = Math.min(10, Math.max(3, opts.count ?? 6));
  const result = await runPipeline<Ground, MCQ[]>({
    id: 'mcq',
    rev: 1,
    ground: () => ground(opts.domain || 'dsa', opts.topic || 'core concepts', opts.difficulty, want),
    // NOT cached. A second request for questions on the same topic must produce DIFFERENT
    // questions — that is the entire point of asking twice — so a cache here would turn
    // "generate another set" into "show me the same set". Contrast the reading-list pipeline,
    // where the right answer genuinely is the same answer.
    cacheKey: () => null,
    prompt: buildPrompt,
    parse: (raw) => {
      const j = parseJSON<any>(raw);
      return (Array.isArray(j) ? j : j.questions ?? j.items ?? []) as MCQ[];
    },
    // Order matters: everything free runs before the stage that costs a model call, so a batch
    // with duplicate options never reaches the key check.
    verify: [shapeCheck, structureCheck, dedupeCheck, balanceCheck, keyCheck],
    repairRounds: 1,
    degrade: () => null,   // an unverified quiz is worse than no quiz — let the job report failure
  });
  return { result, produced: result.value.length };
}

/**
 * How many of the model's questions the verifiers threw away.
 *
 * Read off the shape check's "N of M well-formed" note, which records M — what the model actually
 * produced on the final attempt. Reporting this matters: a run that stored four questions out of
 * eight is not the same event as one that stored four out of four, and the Jobs list could not
 * previously tell them apart.
 */
function rejectedCount(checks: { name: string; note?: string }[], kept: number): number {
  const m = checks.filter((c) => c.name === 'shape').pop()?.note?.match(/of (\d+)/);
  return m ? Math.max(0, Number(m[1]) - kept) : 0;
}

/** Generate and store practice-bank questions. */
export async function generatePractice(opts: {
  domain: string; topic: string; difficulty?: string; count?: number;
}): Promise<QuizRunResult> {
  const { result: r } = await runQuizPipeline(opts);
  const domain = opts.domain || 'dsa';
  const topic = opts.topic || 'core concepts';
  const diff = diffBand(opts.difficulty);

  let inserted = 0, duplicate = 0;
  const ids: number[] = [];
  for (const q of r.value) {
    const res = await query<{ id: number }>(
      `insert into practice_questions (qhash, domain, topic, difficulty, prompt, options, answer, explain_md, source)
       values ($1,$2,$3,$4,$5,$6,$7,$8,'generated') ${upsertNothing('qhash', 'id')} returning id`,
      [md5(domain + q.prompt), domain, topic, diff, q.prompt, JSON.stringify(q.options), q.answer, q.explain ?? null],
    ).catch(() => ({ rows: [] as { id: number }[] }));
    if (res.rows[0]) { inserted++; ids.push(Number(res.rows[0].id)); } else duplicate++;
  }

  const keyNote = r.checks.find((c) => c.name === 'answer-key')?.note ?? '';
  const keysVerified = /agreed on/.test(keyNote);
  for (const id of ids) {
    await recordProvenance('practice', id, {
      pipeline: 'mcq', rev: 1, model: r.model, checks: r.checks, attempts: r.attempts, degraded: r.degraded,
    });
  }
  return {
    questions: r.value, inserted, duplicate,
    rejected: rejectedCount(r.checks, r.value.length),
    checks: r.checks, keysVerified, ms: r.totalMs,
  };
}

/** Generate and store a titled quiz attached to a track. */
export async function generateQuiz(opts: {
  domain: string; topic: string; difficulty?: string; count?: number; trackId: number; title: string;
}): Promise<QuizRunResult & { id: number | null }> {
  const { result: r } = await runQuizPipeline(opts);
  const res = await query<{ id: number }>(
    `insert into quizzes (track_id, title, questions, generated_by) values ($1,$2,$3,'generated')
     ${upsertNothing('track_id, title', 'id')} returning id`,
    [opts.trackId, opts.title, JSON.stringify(r.value)],
  ).catch(() => ({ rows: [] as { id: number }[] }));
  const id = res.rows[0] ? Number(res.rows[0].id) : null;
  const keyNote = r.checks.find((c) => c.name === 'answer-key')?.note ?? '';
  if (id != null) {
    await recordProvenance('quiz', id, {
      pipeline: 'mcq', rev: 1, model: r.model, checks: r.checks, attempts: r.attempts, degraded: r.degraded,
    });
  }
  return {
    id, questions: r.value, inserted: id ? 1 : 0, duplicate: id ? 0 : 1,
    rejected: rejectedCount(r.checks, r.value.length),
    checks: r.checks, keysVerified: /agreed on/.test(keyNote), ms: r.totalMs,
  };
}

export const _internals = { shapeCheck, structureCheck, dedupeCheck, balanceCheck, keyCheck, MIN_KEEP, OVER_ASK };
