/**
 * Editorials and code review, grounded in what the code actually does.
 *
 * ── The problem ─────────────────────────────────────────────────────────────
 * `reviewCode` sends the learner's source to a model and returns whatever comes back. It never
 * runs the code — in a codebase that owns a sandboxed runner used twenty-five lines away, inside
 * `genCodeExercise`, to prove a reference solution works. So the reviewer is guessing at exactly
 * the questions the machine could answer outright: does it compile, does it pass, where does it
 * fail. A reviewer that says "this looks correct" about a program failing test 2 is worse than no
 * reviewer, because it is confidently wrong about the one thing the learner came to check.
 *
 * The same file already contains the checks that would catch some of this — `heuristicReview`
 * greps for a missing stdin read, a missing print, likely integer overflow. They run only when
 * the model is UNAVAILABLE. The static analysis is treated as a consolation prize for being
 * offline, when it is evidence the model should have been given in the first place.
 *
 * `generateEditorial` has a second problem on top: it is recomputed on every single request. An
 * editorial is a property of the exercise, identical for every learner and every visit, and on
 * the local 7B that is ~30 s of generation repeated forever.
 *
 * ── What this does instead ──────────────────────────────────────────────────
 * GROUND — run the code against the exercise's real tests in the sandbox, and run the static
 *          checks. The model is handed verdicts and failing cases, not asked to imagine them.
 * VERIFY — the review must not contradict the run. If every test passed, a review whose headline
 *          is "this is incorrect" is rejected; if a test failed, a review that calls it correct is
 *          rejected. This is a narrow check on purpose: it is the one claim the sandbox can settle.
 * CACHE  — editorials by (exercise, solution) so the second reader waits milliseconds. Reviews are
 *          keyed by the code itself, which means re-reviewing an unchanged program is free — the
 *          common case when a learner clicks twice.
 */
import { query } from '../../db.js';
import { runPipeline, sha, pass, repair, minLength, hasSections, type Verifier } from '../pipeline.js';
import { MODELS } from '../provider.js';
import { config } from '../../config.js';

// ── Static analysis (the offline checks, promoted to evidence) ──────────────

export interface StaticFinding { tag: string; detail: string }

/**
 * Cheap structural facts about a program.
 *
 * These were the offline fallback's entire output. As evidence in a prompt they are worth more
 * than they were as a review: a model told "there is no stdin read in this program" writes about
 * the actual defect instead of speculating about style.
 */
export function staticFindings(language: string, code: string): StaticFinding[] {
  const out: StaticFinding[] = [];
  const lines = code.split('\n');
  out.push({ tag: 'size', detail: `${lines.length} lines, ${code.length} characters` });

  if (/\bTODO\b|\bFIXME\b/i.test(code)) out.push({ tag: 'unfinished', detail: 'contains TODO/FIXME' });
  if (!/input|scanf|cin|readline|Scanner|stdin|read\(|gets|BufferedReader|getline/i.test(code)) {
    out.push({ tag: 'no-stdin', detail: 'no obvious read from stdin, but the judge feeds input on stdin' });
  }
  if (!/print|cout|println|System\.out|process\.stdout|fmt\.Print|puts|echo|write\(/i.test(code)) {
    out.push({ tag: 'no-stdout', detail: 'no obvious write to stdout, but the judge reads the answer from stdout' });
  }
  // Loop nesting depth, by indentation of loop keywords — crude, and enough to say "there is a
  // doubly-nested loop here" which is the complexity question a learner usually has.
  let depth = 0, maxDepth = 0;
  for (const l of lines) {
    if (/^\s*(for|while)\b|\bfor\s*\(|\bwhile\s*\(/.test(l)) {
      const indent = (l.match(/^\s*/) ?? [''])[0].length;
      depth = Math.max(1, Math.round(indent / 2) + 1);
      maxDepth = Math.max(maxDepth, depth);
    }
  }
  if (maxDepth >= 2) out.push({ tag: 'nested-loops', detail: `loop nesting looks ${maxDepth} deep — check it against the constraints` });
  if (/\bint\b/.test(code) && /[*+]/.test(code) && /(c\+\+|^c$|java|go)/i.test(language)) {
    out.push({ tag: 'overflow-risk', detail: 'fixed-width int arithmetic — check for overflow on large inputs' });
  }
  return out;
}

// ── Grounding ───────────────────────────────────────────────────────────────

export interface TestOutcome { index: number; ok: boolean; stdin: string; expected: string; got: string; note: string }

interface ReviewGround {
  language: string;
  code: string;
  prompt: string | null;
  statics: StaticFinding[];
  /** Null when there was no exercise to test against, or the sandbox was unavailable. */
  tests: { passed: number; total: number; failures: TestOutcome[]; ran: boolean; why?: string } | null;
}

const norm = (s: string) => s.replace(/\r\n/g, '\n').replace(/[ \t]+$/gm, '').replace(/\n+$/, '');

/**
 * Run the learner's code against the exercise's stored tests.
 *
 * Bounded hard: at most 4 tests and 6 s each. This is a review, not the judge — `POST
 * /api/code/exercises/:slug/submit` is the judge and runs the full suite. What the reviewer needs
 * is enough evidence to talk about, and the first failing case is worth more than the last.
 */
async function runAgainstTests(slug: string | null, language: string, code: string): Promise<ReviewGround['tests']> {
  if (!slug) return null;
  const ex = await query<{ tests: any }>('select tests from code_exercises where slug=$1', [slug]).catch(() => ({ rows: [] as any[] }));
  const raw = ex.rows[0]?.tests;
  if (!raw) return null;
  let tests: { stdin: string; expected: string }[];
  try { tests = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { return null; }
  if (!Array.isArray(tests) || !tests.length) return null;

  let runCode: typeof import('../../code/runner.js').runCode;
  try { ({ runCode } = await import('../../code/runner.js')); }
  catch (e) { return { passed: 0, total: tests.length, failures: [], ran: false, why: `sandbox unavailable: ${e instanceof Error ? e.message.slice(0, 80) : e}` }; }

  const slice = tests.slice(0, 4);
  const failures: TestOutcome[] = [];
  let passed = 0;
  for (let i = 0; i < slice.length; i++) {
    const t = slice[i];
    let r;
    try { r = await runCode(language, code, String(t.stdin ?? ''), 6000); }
    catch (e) { return { passed, total: slice.length, failures, ran: false, why: `sandbox failed: ${e instanceof Error ? e.message.slice(0, 80) : e}` }; }
    const got = norm(r.stdout ?? '');
    const want = norm(String(t.expected ?? ''));
    if (r.ok && got === want) { passed++; continue; }
    failures.push({
      index: i + 1, ok: false, stdin: String(t.stdin ?? '').slice(0, 400),
      expected: want.slice(0, 400), got: got.slice(0, 400),
      note: r.timedOut ? 'timed out' : !r.ok ? `did not run cleanly: ${(r.stderr ?? '').slice(0, 200)}` : 'wrong output',
    });
  }
  return { passed, total: slice.length, failures, ran: true };
}

// ── Verifiers ───────────────────────────────────────────────────────────────

/** Phrases a review uses to render a verdict on correctness, in either direction. */
const SAYS_CORRECT = /\b(is|looks|appears)\s+(correct|right|valid)\b|\bno\s+(bugs|issues|errors)\b|\bcorrectly\s+(solves|implements|handles)\b|\bpasses\s+all\b/i;
const SAYS_WRONG = /\b(is|looks|appears)\s+(incorrect|wrong|buggy)\b|\bdoes\s+not\s+(work|solve|handle)\b|\bfails?\s+to\b|\bbug\b/i;

/**
 * The review must not contradict the sandbox.
 *
 * Deliberately the narrowest possible check. It says nothing about whether the review is INSIGHTFUL
 * — that is not machine-decidable and pretending otherwise would produce a gate that rejects good
 * reviews for failing to use the right words. It only catches the case where the model asserts
 * something the run has already settled, which is both checkable and the failure a learner is most
 * damaged by.
 *
 * It stays silent whenever the tests did not run, because then there is nothing to contradict.
 */
const consistentWithRun: Verifier<string, ReviewGround> = {
  name: 'matches-test-run',
  check: (md, g) => {
    if (!g.tests?.ran) return pass('no test run to check against');
    const allPassed = g.tests.failures.length === 0 && g.tests.passed === g.tests.total;

    if (allPassed && SAYS_CORRECT.test(md)) return pass(`${g.tests.passed}/${g.tests.total} passed, review agrees`);
    if (allPassed && SAYS_WRONG.test(md) && !/edge case|might|could|consider|if the input/i.test(md)) {
      return repair(
        `You called this solution incorrect, but it PASSES all ${g.tests.total} of the exercise's tests — I ran it. `
        + `Do not claim it is broken. If you see a genuine edge case the tests miss, say so as a hypothetical and name the input.`,
        'review contradicted a passing run');
    }
    if (!allPassed && SAYS_CORRECT.test(md)) {
      const f = g.tests.failures[0];
      return repair(
        `You called this solution correct, but it FAILS test ${f.index} — I ran it. `
        + `Input:\n${f.stdin}\nExpected:\n${f.expected}\nGot:\n${f.got}\n`
        + `Explain why that happens and what is wrong, under ## Correctness.`,
        'review contradicted a failing run');
    }
    return pass(g.tests.failures.length ? `${g.tests.passed}/${g.tests.total} passed` : 'no verdict claimed');
  },
};

/** A review that does not mention the failing test is not a review of this program. */
const addressesFailure: Verifier<string, ReviewGround> = {
  name: 'addresses-failure',
  check: (md, g) => {
    const f = g.tests?.ran ? g.tests.failures[0] : undefined;
    if (!f) return pass('nothing failing to address');
    // Does the review engage with the failure at all? Looking for the expected or actual output,
    // or an explicit mention of a failing test.
    const mentions = /fail|incorrect|wrong output|test \d|does not (produce|output|handle)/i.test(md)
      || (f.expected.length > 2 && md.includes(f.expected.split('\n')[0]))
      || (f.got.length > 2 && md.includes(f.got.split('\n')[0]));
    return mentions
      ? pass('failure is addressed')
      : repair(
        `This program fails test ${f.index} (input "${f.stdin.slice(0, 80)}" → expected "${f.expected.slice(0, 60)}", got "${f.got.slice(0, 60)}") `
        + `and your review does not mention it. Lead with that under ## Correctness.`,
        'failure not addressed');
  },
};

// ── Code review ─────────────────────────────────────────────────────────────

const REVIEW_SECTIONS = ['## Correctness', '## Complexity', '## Style', '## Edge cases'];

function reviewPrompt(g: ReviewGround, feedback?: string) {
  const evidence: string[] = [];
  if (g.tests?.ran) {
    evidence.push(g.tests.failures.length
      ? `I RAN this code against the exercise's tests: ${g.tests.passed}/${g.tests.total} passed.\n`
        + g.tests.failures.map((f) =>
          `  Test ${f.index} FAILED (${f.note}).\n    input:    ${f.stdin.replace(/\n/g, '\\n').slice(0, 200)}\n`
          + `    expected: ${f.expected.replace(/\n/g, '\\n').slice(0, 200)}\n    actual:   ${f.got.replace(/\n/g, '\\n').slice(0, 200)}`).join('\n')
      : `I RAN this code against the exercise's tests: all ${g.tests.total} passed. It is correct on those inputs — review it for complexity, style and edge cases the tests do not cover.`);
  } else if (g.tests && !g.tests.ran) {
    evidence.push(`The tests could not be run (${g.tests.why}), so nothing about correctness has been verified.`);
  }
  if (g.statics.length) {
    evidence.push('Static observations:\n' + g.statics.map((s) => `  - ${s.detail}`).join('\n'));
  }

  return {
    system:
      'You are a senior engineer reviewing a competitive-programming solution. '
      + 'You are given the RESULT OF ACTUALLY RUNNING the code — treat it as fact and never contradict it. '
      + 'Return concise Markdown under exactly these headings: ## Correctness, ## Complexity, ## Style, ## Edge cases. '
      + 'Be specific and point at concrete lines or ideas. Do NOT rewrite the whole solution.',
    user:
      (g.prompt ? `Problem:\n${g.prompt.slice(0, 1500)}\n\n` : '')
      + `Language: ${g.language}\nCode:\n\`\`\`\n${g.code.slice(0, 4000)}\n\`\`\`\n\n`
      + (evidence.length ? `── Evidence ──\n${evidence.join('\n\n')}\n` : '')
      + (feedback ? `\n── Your previous review was rejected ──\n${feedback}\n` : ''),
    opts: { maxTokens: 700, temperature: 0.3, model: MODELS.chat, timeoutMs: config.ai.chatTimeoutMs },
  };
}

export interface ReviewResult {
  review: string;
  provider: string;
  cached: boolean;
  /** What the sandbox found, surfaced so the UI can show it whether or not the model ran. */
  tests: { passed: number; total: number; ran: boolean; failures: TestOutcome[] } | null;
  statics: StaticFinding[];
  checks: { name: string; ok: boolean; note?: string }[];
  ms: number;
}

export async function reviewCodePipeline(input: {
  language: string; code: string; slug?: string | null; prompt?: string | null;
}): Promise<ReviewResult> {
  const language = input.language || 'text';
  const code = String(input.code ?? '');

  const r = await runPipeline<ReviewGround, string>({
    id: 'code-review',
    rev: 1,
    ground: async () => ({
      language, code, prompt: input.prompt ?? null,
      statics: staticFindings(language, code),
      tests: await runAgainstTests(input.slug ?? null, language, code),
    }),
    // Keyed on the CODE, so clicking review twice on an unchanged program is free. Includes the
    // test outcome, because the same code against a changed exercise is a different review.
    cacheKey: (g) => sha(`${g.language}|${sha(g.code)}|${g.tests ? `${g.tests.passed}/${g.tests.total}` : 'no-tests'}`),
    cacheTtlMs: 7 * 86_400_000,
    prompt: reviewPrompt,
    verify: [
      minLength<ReviewGround>(120, 'review'),
      hasSections<ReviewGround>(REVIEW_SECTIONS),
      consistentWithRun,
      addressesFailure,
    ],
    repairRounds: 1,
    // The deterministic review: the sandbox result plus the static findings, written out plainly.
    // Not an apology — this is genuinely the most useful part of a review, and it is the part
    // that is always true.
    degrade: (g, why) => {
      const parts = ['## Correctness'];
      if (g.tests?.ran) {
        parts.push(g.tests.failures.length
          ? `Ran against the exercise's tests: **${g.tests.passed}/${g.tests.total} passed**.\n\n`
            + g.tests.failures.map((f) =>
              `- **Test ${f.index} failed** (${f.note}).\n  - input: \`${f.stdin.replace(/\n/g, '\\n').slice(0, 160)}\`\n`
              + `  - expected: \`${f.expected.replace(/\n/g, '\\n').slice(0, 160)}\`\n  - got: \`${f.got.replace(/\n/g, '\\n').slice(0, 160)}\``).join('\n')
          : `Ran against the exercise's tests: **all ${g.tests.total} passed.**`);
      } else {
        parts.push('_The tests could not be run, so correctness was not verified._');
      }
      if (g.statics.length) {
        parts.push('\n## Automated checks', g.statics.map((s) => `- ${s.detail}`).join('\n'));
      }
      parts.push(`\n_The AI reviewer was unavailable (${why.slice(0, 120)}), so this is the machine-checked part only._`);
      return parts.join('\n');
    },
  });

  // The sandbox result comes back from the RUN's own grounding rather than being recomputed —
  // re-running a learner's program to populate a response field would double the cost of the one
  // stage that actually executes code.
  // `ground` is only ever absent on an earlyKey cache hit, and this pipeline deliberately does not
  // use one: the review depends on the TEST RESULT, which is grounding, so skipping grounding
  // would let a passing review be served for code that now fails. The fallback keeps the type
  // honest rather than asserting that can never happen.
  const t = r.ground?.tests ?? null;
  return {
    review: r.value, provider: r.provider, cached: r.cached,
    tests: t ? { passed: t.passed, total: t.total, ran: t.ran, failures: t.failures } : null,
    statics: r.ground?.statics ?? staticFindings(language, code),
    checks: r.checks, ms: r.totalMs,
  };
}

// ── Editorial ───────────────────────────────────────────────────────────────

/** The editorial's cache identity. One definition, used as both the early and the grounded key —
 *  see the note at the call site for why they must not drift apart. */
const editorialKey = (title: string, prompt: string, solution: string | null) =>
  sha(`${title}|${sha(prompt)}|${solution ? sha(solution) : 'none'}`);

interface EditorialGround {
  title: string; prompt: string; language: string; solution: string | null;
  /** Whether the reference solution actually runs against the stored tests. */
  proven: { passed: number; total: number; ran: boolean } | null;
}

const EDITORIAL_SECTIONS = ['## Idea', '## Approach', '## Complexity', '## Pitfalls'];

/** The editorial must not paste the reference solution wholesale — it is meant to explain it. */
const notJustTheSolution: Verifier<string, EditorialGround> = {
  name: 'explains-not-pastes',
  check: (md, g) => {
    if (!g.solution) return pass('no reference solution to compare');
    const body = md.replace(/```[\s\S]*?```/g, '');            // prose only
    if (body.replace(/\s+/g, ' ').trim().length < 300) {
      return repair('Your editorial is almost entirely code. Explain the IDEA in prose — why this approach works, what the key insight is, what the complexity is and why. The code is a footnote.',
        'prose too thin');
    }
    return pass(`${body.length} chars of prose`);
  },
};

export async function generateEditorialPipeline(input: {
  slug?: string; title: string; prompt: string; language?: string | null; solution?: string | null;
}): Promise<{ editorial: string; provider: string; cached: boolean; checks: { name: string; ok: boolean; note?: string }[]; ms: number }> {
  const language = input.language || 'text';

  const r = await runPipeline<EditorialGround, string>({
    id: 'editorial',
    rev: 1,
    ground: async () => {
      const solution = input.solution ?? null;
      let proven: EditorialGround['proven'] = null;
      if (input.slug && solution) {
        const t = await runAgainstTests(input.slug, language, solution);
        proven = t ? { passed: t.passed, total: t.total, ran: t.ran } : null;
      }
      return { title: input.title, prompt: input.prompt, language, solution, proven };
    },
    // The editorial for an exercise is the same for everyone who ever opens it. Keyed on the
    // exercise's content so a rewritten prompt or solution produces a new one, and on nothing
    // user-specific. This is the change that takes the second reader from ~30 s to a SELECT.
    //
    // As an EARLY key, because everything it depends on is already in hand: grounding here runs
    // the reference solution in Docker, and paying ~900 ms to prove something a cached answer was
    // already built from is the cache failing at its one job. The grounded key below is the same
    // expression, so a miss still stores under the same identity.
    earlyKey: () => editorialKey(input.title, input.prompt, input.solution ?? null),
    cacheKey: (g) => editorialKey(g.title, g.prompt, g.solution),
    prompt: (g, feedback) => ({
      system: 'You write concise competitive-programming editorials. Output Markdown with sections '
        + '## Idea, ## Approach, ## Complexity, ## Pitfalls. Explain the REASONING — a reader should be able '
        + 'to re-derive the solution from your explanation without the code. Do not merely paste the solution.',
      user: `Problem: ${g.title}\n\n${g.prompt}\n\n`
        + (g.solution
          ? `A reference solution — explain its idea, do not just repeat it:\n\`\`\`${g.language}\n${g.solution.slice(0, 2000)}\n\`\`\`\n`
            + (g.proven?.ran
              ? `(I ran it: ${g.proven.passed}/${g.proven.total} of the exercise's tests pass, so this approach is known to be correct.)\n`
              : '')
          : '')
        + (feedback ? `\nYour previous attempt was rejected. ${feedback}\n` : ''),
      opts: { maxTokens: 700, temperature: 0.4, model: MODELS.chat, timeoutMs: config.ai.chatTimeoutMs },
    }),
    verify: [
      minLength<EditorialGround>(200, 'editorial'),
      hasSections<EditorialGround>(EDITORIAL_SECTIONS),
      notJustTheSolution,
    ],
    repairRounds: 1,
    degrade: (g) => `## Idea
Read the input exactly as specified, compute the required result, and print it in the exact output format.

## Approach
Trace the examples by hand first, then translate the transformation into code. The reference solution below is one correct approach — read it for the *idea*, not to copy.

## Complexity
Target a solution that fits the constraints (commonly \`O(n)\` or \`O(n log n)\`); re-check nested loops against the input bounds.

## Pitfalls
- Boundary values: empty input, single element, maximum sizes.
- Output formatting: trailing spaces/newlines, integer vs. float precision.
- Integer overflow in languages with fixed-width ints.
${g.solution ? `\n## Reference solution\n\`\`\`${g.language}\n${g.solution}\n\`\`\`${g.proven?.ran ? `\n\n_Verified: ${g.proven.passed}/${g.proven.total} of this exercise's tests pass with this solution._` : ''}` : ''}

_No AI provider is available, so this is a template editorial._`,
  });

  return { editorial: r.value, provider: r.provider, cached: r.cached, checks: r.checks, ms: r.totalMs };
}

export const _internals = { staticFindings, consistentWithRun, addressesFailure, notJustTheSolution, SAYS_CORRECT, SAYS_WRONG };
