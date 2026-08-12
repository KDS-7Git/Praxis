/**
 * The SILENT EXAMINER — the judging half of an interview turn.
 *
 * Why a second model call. The live interviewer is deliberately denied `brief.optimal`
 * (`interview.ts` → `interviewerBrief`), for a good reason recorded there: a 7–9B model hands over
 * whatever is in its context the moment the candidate says "I'm stuck". But an interviewer with no
 * reference solution cannot know whether an answer is right, so it guessed — and guessed both ways.
 * In the round that motivated this module it objected to a CORRECT `slow->next` (a reading of the
 * candidate's own words it never bothered to disambiguate) and then failed to notice the genuine
 * ambiguity in the next answer. One mechanism, two opposite miscalibrations.
 *
 * So the judgement happens in a call that never speaks: it sees `optimal`, it must simulate, and it
 * must produce a witness input before it may call anything wrong. Only a filtered subset of its
 * output reaches the speaking call — the verdict, what was right, the symptom and the witness —
 * never the fix and never the reference algorithm. That split is what lets the interviewer say "yes,
 * that's correct, now write it" without also being able to leak the solution.
 *
 * The load-bearing safety property is the witness requirement. A hallucinated witness is a specific,
 * checkable claim the candidate can push back on ("no, my algorithm returns 4 there"); a vague
 * verdict is not. Failing toward `unclear` is always preferred to failing toward an objection.
 */
import { chat, getProvider, MODELS, type ChatMessage } from './provider.js';
import { parseJSON } from './generation.js';
import { problemFacts, type ResolvedProblem, type SolutionBrief } from './mentor.js';
import { config } from '../config.js';
import { slugTopic, type Assessment, type IvState, type PhaseSpec } from './interview-phase.js';

const EXAMINER_SYS = `You are the SILENT EXAMINER behind a live technical interview. You never speak to the candidate. You read the candidate's LAST message (and their current code, if any) and return a structured judgement that the interviewer will then act on.

You are given the private reference solution. Use it ONLY to judge. Your verdict is the only thing that decides whether the interviewer agrees, challenges, or asks for a clarification — a careless verdict does real damage in both directions.

HOW TO JUDGE — in this order:
1. PRECISION FIRST. Decide whether what the candidate said is precise enough to be judged at all. An algorithm sketch is precise only if you could implement it from their words with no choices left to you. If the loop's termination predicate, the pointer gap, the index base, the base case, or the returned expression is not pinned down, it is NOT precise: set "precision":"ambiguous", list the exact missing commitments in "missing", set "verdict":"unclear", and stop. NEVER call something wrong because one possible reading of it is wrong.
   BUT: precision is a test of THEIR WORDS, not of your confidence. If they have stated the stopping condition, the pointer relationship and the returned expression — even informally, even with typos — the answer IS precise and you MUST judge it. Do not retreat to "ambiguous" because you would have liked more detail, and never list under "missing" something they have already said.
2. SIMULATE, IN WRITING. If it is precise, run it — actually run it, in the "trace" field, on a concrete small input. Write where each pointer sits after the setup, how many times the loop body runs, where each pointer ends, and what the return expression evaluates to. Then compare that value against the reference answer for the same input. Choose the smallest inputs that could break it, including: the case where the answer is the first element, the case where it is the last, a single-element input, and the case where a parameter equals the size of the input. A verdict without a written trace is a guess, and "unclear" is not a licence to skip the work — if the answer is precise, trace it.
3. CREDIT. Say what is genuinely right, specifically, in their own terms. A candidate can be right about the technique and wrong about one boundary — record both.
4. WITNESS OR SILENCE. Only claim an error you can witness. To say it is wrong you must give one concrete input, the output their algorithm produces on it, and the correct output — all three taken from your own trace. If you cannot construct that witness, you do not know that it is wrong: set "verdict":"unclear".

RULES:
- Judge THEIR approach on its own terms. An approach that differs from the reference but is correct IS correct. Do not require the reference's algorithm, its loop shape, or its complexity.
- Off-by-one errors are the most common real defect and the most common false accusation. Settle them ONLY by counting in the trace, never by intuition.
- Never write the fix. "flaw" states the symptom; it never says what to change.
- "settles" is what their answer actually put to bed. List a topic there only if it is genuinely resolved.

Respond ONLY as JSON:
{"precision":"precise|ambiguous","missing":["the exact commitment they have not made — omit anything they already stated"],"trace":"your written simulation: input, pointer positions after setup, loop iterations, final positions, value returned, and the reference answer for that same input","verdict":"correct|partly-correct|wrong|unclear|off-topic","correct":["what they got right, specific, in their terms — [] only if genuinely nothing"],"flaw":"the single most important error, stated as a symptom, no fix","witness":{"input":"the concrete input","theirs":"what their algorithm returns on it","expected":"the correct answer"},"phaseSatisfied":true|false,"settles":["short-topic-slug"],"opens":["short-topic-slug"],"note":"one line for the interviewer's eyes only"}
Use "" or [] for anything that does not apply. Never omit a key.`;

/** Fail-open: no judgement means no objection. `unclear` routes the speaker to "pin them down",
 *  which is the safe move when we do not know — never a challenge, never a false confirmation. */
export const noAssessment = (note = ''): Assessment => ({
  precision: 'ambiguous', missing: [], verdict: 'unclear', correct: [], flaw: '',
  witness: null, trace: '', phaseSatisfied: false, settles: [], opens: [], note,
});

const strArr = (v: unknown, cap: number, each: number): string[] =>
  (Array.isArray(v) ? v : []).map((s) => String(s ?? '').replace(/\s+/g, ' ').trim())
    .filter(Boolean).slice(0, cap).map((s) => s.slice(0, each));

const str = (v: unknown, cap: number): string => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, cap);

const VERDICTS = new Set(['correct', 'partly-correct', 'wrong', 'unclear', 'off-topic']);

/**
 * Coerce a model reply into an Assessment, and enforce the witness rule structurally.
 *
 * The prompt asks for a witness before any "wrong"; prompts are not guarantees, so a `wrong` or
 * `partly-correct` verdict that arrives without a usable witness (or without a flaw to name) is
 * demoted to `unclear` here. That demotion is the difference between "the interviewer challenges
 * you on something concrete" and "the interviewer tells you you're wrong and cannot say why" —
 * which is the behaviour this whole change exists to delete.
 */
export function normalizeAssessment(raw: any): Assessment {
  const a = noAssessment();
  if (!raw || typeof raw !== 'object') return a;
  a.precision = raw.precision === 'precise' ? 'precise' : 'ambiguous';
  a.verdict = VERDICTS.has(String(raw.verdict)) ? String(raw.verdict) as Assessment['verdict'] : 'unclear';
  a.missing = strArr(raw.missing, 4, 200);
  a.correct = strArr(raw.correct, 4, 200);
  a.flaw = str(raw.flaw, 300);
  a.note = str(raw.note, 300);
  a.trace = str(raw.trace, 900);
  a.settles = strArr(raw.settles, 8, 40).map(slugTopic).filter(Boolean);
  a.opens = strArr(raw.opens, 8, 40).map(slugTopic).filter(Boolean);
  a.phaseSatisfied = raw.phaseSatisfied === true;

  const w = raw.witness;
  const input = str(w?.input, 200);
  const theirs = str(w?.theirs, 120);
  const expected = str(w?.expected, 120);
  // A witness is only a witness if it says what their algorithm does AND what the answer is.
  a.witness = input && theirs && expected ? { input, theirs, expected } : null;

  // An ambiguous answer cannot carry a verdict — that is the whole point of judging precision first.
  if (a.precision === 'ambiguous' && a.verdict !== 'off-topic') a.verdict = 'unclear';
  // A model that traced the algorithm and then filed no missing commitments was not actually
  // uncertain about the words — it just declined to commit. Treat a traced answer as precise, so the
  // interviewer stops asking the candidate to restate what they have already stated.
  if (a.verdict === 'unclear' && a.trace && !a.missing.length) a.precision = 'precise';
  // No witness, no accusation.
  if ((a.verdict === 'wrong' || a.verdict === 'partly-correct') && !a.witness && !a.flaw) a.verdict = 'unclear';
  if (a.verdict === 'wrong' && !a.witness) a.verdict = a.flaw ? 'partly-correct' : 'unclear';
  if (a.verdict === 'unclear' || a.verdict === 'off-topic') a.phaseSatisfied = false;
  if (a.verdict === 'correct') { a.flaw = ''; a.witness = null; }
  return a;
}

/** The examiner is the only place `optimal` is allowed in-round. It never reaches the speaker. */
function referenceFor(brief: SolutionBrief | null): string {
  if (!brief) {
    return 'NO reference solution is available. You cannot verify correctness — set "verdict":"unclear" unless the candidate contradicts the problem statement itself, and never assert an approach is wrong.\n';
  }
  const parts = [
    brief.restatement ? `- What it really asks: ${brief.restatement}` : '',
    brief.bruteForce ? `- Brute force: ${brief.bruteForce}` : '',
    brief.keyInsight ? `- The unlocking idea: ${brief.keyInsight}` : '',
    brief.optimal ? `- The OPTIMAL approach and its complexity: ${brief.optimal}` : '',
    brief.pitfalls ? `- Known wrong paths and missed edge cases: ${brief.pitfalls}` : '',
  ].filter(Boolean);
  if (!parts.length) {
    return 'NO reference solution is available. You cannot verify correctness — set "verdict":"unclear" unless the candidate contradicts the problem statement itself, and never assert an approach is wrong.\n';
  }
  return `PRIVATE REFERENCE SOLUTION — for judging only:\n${parts.join('\n')}\n`;
}

export interface AssessInput {
  problem: ResolvedProblem;
  isCustom: boolean;
  brief: SolutionBrief | null;
  spec: PhaseSpec;
  state: IvState;
  transcript: { role: string; content: string }[];
  message: string;
  code?: string;
  wantHint?: boolean;
}

/**
 * Judge the candidate's last message. Never throws — a dead provider degrades to `unclear`, which
 * makes the interviewer ask a pin-down question instead of inventing a challenge.
 *
 * Skipped entirely when there is nothing to judge: a bare hint request, a one-word message, or a
 * heuristic provider. Skipping costs one call and loses nothing, because there was no claim to check.
 */
export async function assessAnswer(o: AssessInput): Promise<Assessment> {
  const id = getProvider().id;
  const msg = String(o.message ?? '').trim();
  if (id === 'heuristic') return noAssessment('no provider');
  // A hint request or a two-word reply contains no claim. Judging it produces noise, not signal.
  if (!msg || msg.length < 12 || /^\(asks for a hint\)$/i.test(msg)) return noAssessment('nothing to judge');

  // The last few turns only — the examiner judges the LAST message, and the phase criterion is what
  // tells it what "satisfied" means. Full history would just dilute that.
  const tail = (o.transcript || []).slice(-6)
    .map((m) => `${m.role === 'assistant' ? 'Interviewer' : 'Candidate'}: ${String(m.content ?? '').replace(/\s+/g, ' ').slice(0, 600)}`)
    .join('\n');
  const settled = o.state.probed.filter((p) => p.settled).map((p) => p.topic);

  const user = `${problemFacts(o.problem, o.isCustom)}${referenceFor(o.brief)}
CURRENT PHASE: ${o.spec.label} — ${o.spec.goal}
"phaseSatisfied" is true ONLY if: ${o.spec.satisfied}
Topics already settled (do not re-open, do not list them in "opens"): ${settled.join(', ') || 'none'}

Recent exchange:
${tail || '(nothing yet)'}

THE CANDIDATE'S LAST MESSAGE — this is what you must judge:
${msg.slice(0, 4000)}
${o.code && o.code.trim() ? `\nTheir current code:\n${o.code.slice(0, 3000)}\n` : ''}`;

  const msgs: ChatMessage[] = [{ role: 'system', content: EXAMINER_SYS }, { role: 'user', content: user }];
  let raw = '';
  try {
    raw = String(await chat(msgs, {
      // The written trace is the whole point of this call — it is what forces the model to simulate
      // instead of shrugging — and it does not fit alongside eleven other fields in a small budget.
      // Measured symptom of getting this wrong: every verdict came back "unclear", not because the
      // model was uncertain but because its JSON was cut mid-object and the parse threw
      // ("Unexpected end of JSON input"), which the fail-open path then reported as unclear. A silent
      // degradation that is indistinguishable from an honest "I don't know".
      json: true, maxTokens: 1400, temperature: 0.1,
      model: MODELS.chat, timeoutMs: config.ai.chatTimeoutMs,
    }));
    return normalizeAssessment(parseJSON(raw));
  } catch (e) {
    // Same reasoning as the speaker's fallback: degrade loudly in the log, silently in the room. The
    // reply LENGTH is in the message on purpose — a truncated judgement and a dead provider produce
    // the identical "unclear" verdict downstream, and without this you cannot tell them apart.
    console.warn(`[interview] examiner ("${id}") failed; the turn will ask rather than challenge:`,
      e instanceof Error ? e.message : e,
      raw ? `(reply was ${raw.length} chars, ends: ${JSON.stringify(raw.slice(-80))})` : '(no reply)');
    return noAssessment('examiner unavailable');
  }
}
