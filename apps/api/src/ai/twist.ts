/**
 * Level-scaled problem VARIANTS.
 *
 * The complaint this answers: interviews served textbook problems, so anyone who had seen the
 * problem before recited the answer and learned nothing. A real interviewer rarely asks the
 * canonical version — they ask a cousin of it, and the candidate has to actually think.
 *
 * So above L1 a model rewrites the problem: different framing, different constraints, a different
 * question about the same underlying structure. The point is that the memorised solution should
 * NOT drop straight in, while the problem stays fair, self-contained and solvable.
 *
 * What a twist is NOT
 * ------------------
 * Appending a complexity budget to the statement — "…now do it in O(1) extra space" — is not a
 * twist, and no interviewer says it that way. They ask the question; if they want to push on
 * efficiency they do it out loud, after you have committed to an approach. That is what
 * `extension` is for: it is handed to the INTERVIEWER as a follow-up to raise mid-round, and is
 * deliberately kept out of the printed statement the candidate reads.
 *
 * Grounding
 * ---------
 * A twisted problem is a genuinely different problem from its original, so it must not inherit the
 * original's identity. Two concrete traps, both verified in this codebase:
 *   • groundProblem() re-reads the statement from code_exercises whenever the client posts a
 *     `slug`, discarding whatever text the client had — a twist reusing a real slug silently
 *     reverts to the original on the very next turn.
 *   • briefCacheKey() is `platform:problemId`, so a twist sharing an id would be handed the
 *     ORIGINAL problem's cached solution brief, and the interviewer would steer toward the wrong
 *     solution with total confidence.
 * Hence `twistedProblemId()` below, and hence a twisted problem is returned WITHOUT a slug.
 */
import { createHash } from 'node:crypto';
import { generate, getProvider, MODELS } from './provider.js';
import { parseJSON } from './generation.js';
import { config } from '../config.js';
import type { LevelSpec } from './levels.js';

export interface TwistedProblem {
  /** Rewritten title — never the original's, or the candidate just searches it. */
  name: string;
  /** The full rewritten statement, in Markdown, as the candidate will read it. */
  statement: string;
  /** What actually changed, for the scorecard and for the interviewer's own grounding. */
  changed: string;
  /** A follow-up for the INTERVIEWER to raise mid-round. Never printed in the statement. */
  extension: string;
  /** The problem this was derived from, so the UI can be honest about what happened. */
  basedOn: string;
}

/** Instruction text per twist strength. Ordered 0..4, indexed by LevelSpec.twist. */
const TWIST_BRIEF = [
  '', // 0 — untwisted, this module is not called
  `LIGHT. Keep the underlying algorithm identical. Re-skin the problem into a different concrete
scenario and rename everything. Someone who has memorised the original should still recognise it
after a moment's thought — the point at this level is only that they cannot pattern-match the title.`,

  `MODERATE. Change ONE structural property of the input or the question so the textbook solution
needs real adaptation — e.g. the array becomes cyclic, the tree becomes a DAG, ties must be broken
a specific way, queries are interleaved with updates, or the answer becomes "count the ways"
instead of "find one".
NOT ENOUGH: merely widening the value range, allowing negatives or duplicates, or restating the
same question in new words. Those change nothing about the algorithm. The canonical approach must
still be a useful starting point, but applying it verbatim must now give a WRONG answer — and you
must be able to name the specific input on which it fails.`,

  `HEAVY. Reframe the problem so the NAIVE algorithm is genuinely wrong, not merely slow. Combine
the original with one additional structural requirement (an extra dimension, an ordering guarantee
that must be maintained, updates interleaved with queries, or an adversarial input pattern that
breaks the greedy). A candidate who recites the original solution must produce something
demonstrably incorrect on a specific case — and that case must exist.`,

  `MAXIMUM. Build a genuinely new multi-part problem around the original's core idea. Part one
should be tractable and stand on its own; part two must require rethinking part one's data
structure rather than extending it. This should read like a staff-level onsite question: layered,
open at the edges, and impossible to answer from memory.`,
];

const SYS = `You are a principal engineer who writes ORIGINAL technical interview problems.

You are given a real, well-known problem. Write a NEW problem derived from it, at the requested
strength. Absolute requirements:

- The new problem must be SELF-CONTAINED, unambiguous, and genuinely solvable. State the input
  format, the output format, and the constraints precisely. A competent candidate reading only your
  text must be able to solve it without seeing the original.
- Rename it and re-skin it. The title must NOT be the original's title.
- NEVER write complexity requirements into the statement (no "in O(1) space", no "in linear time",
  no "without extra memory"). Real interviewers do not put that in the problem text. If you want to
  push on efficiency, put it in "extension" instead, where the interviewer will raise it out loud.
- Do NOT include the solution, the algorithm, the technique name, or any hint toward them anywhere
  in the statement. The statement is what the candidate reads.
- Include 1-2 worked examples with concrete input and output, and verify the outputs are correct by
  reasoning through your own examples before you write them down.
- Keep the statement under 350 words.

Reply with ONLY a JSON object, no prose around it:
{
  "name": "the new problem's title",
  "statement": "the full problem statement in Markdown, including Examples and Constraints",
  "changed": "one sentence: what you changed relative to the original and why it breaks a memorised answer",
  "extension": "a harder follow-up the interviewer can raise verbally once the candidate has an approach"
}`;

/**
 * A stable, DISTINCT id for a twisted problem.
 *
 * Derived from the original id, the level and the rewritten text, so: the same twist keeps one
 * identity across the turns of an interview (the brief cache stays warm and consistent), while a
 * different twist of the same original never collides with it — or with the original itself.
 */
export function twistedProblemId(baseId: string, level: number, statement: string): string {
  const h = createHash('md5').update(`${baseId}|${level}|${statement}`).digest('hex').slice(0, 10);
  return `twist-${h}`;
}

/**
 * Rewrite `problem` into a level-appropriate variant. Returns null when no rewrite happened —
 * heuristic provider, a failed call, or output that did not survive validation. Callers MUST treat
 * null as "run the original, and say so": silently serving the original while the UI claims a
 * level-5 twist would be a lie about what the candidate is being tested on.
 */
export async function twistProblem(o: {
  name: string;
  statement: string;
  tags?: string[];
  spec: LevelSpec;
}): Promise<TwistedProblem | null> {
  if (!o.spec.twist) return null;
  if (getProvider().id === 'heuristic') return null;
  const base = (o.statement ?? '').trim();
  // Too little to work from: rewriting a title into a whole problem is invention, not a variant.
  if (base.length < 120) return null;

  const user = `STRENGTH: ${TWIST_BRIEF[o.spec.twist]}

ORIGINAL PROBLEM
Title: ${o.name}
${o.tags?.length ? `Topics: ${o.tags.join(', ')}\n` : ''}Statement:
${base.slice(0, 3000)}`;

  // Retry a couple of times. A 7-9B local model fails this task in three ordinary ways — malformed
  // JSON, handing the original title straight back, and emitting a one-sentence "statement" — and
  // each is a bad roll rather than a permanent inability. Without a retry a single bad roll would
  // silently downgrade a level-5 interview to the textbook problem, which is exactly the outcome
  // this feature exists to prevent. Attempts are cheap next to a wasted interview.
  for (let attempt = 0; attempt < 3; attempt++) {
    const got = await attemptTwist(user, o.name, o.spec.twist);
    if (got) return got;
  }
  return null;
}

/**
 * Token budget for one twist, by strength.
 *
 * A flat 1200 was too small at the top of the range and the failure was invisible: the reply was cut
 * off mid-JSON, parseJSON threw, and the round silently served the textbook problem. Measured on a
 * live 9B model, an L5 attempt died at `Unexpected token l in JSON at position 4398` — almost
 * exactly the 1200-token ceiling in characters.
 *
 * The cause is in the brief, not the model: MAXIMUM asks for a genuinely multi-part problem whose
 * two parts each need their own examples and constraints, so it cannot fit where a LIGHT re-skin
 * does. The prompt still asks for under 350 words; this only stops a reply that overshoots slightly
 * from being destroyed, because a truncated JSON is a total loss while a slightly long statement is
 * perfectly usable.
 */
const budgetFor = (strength: number): number => (strength >= 4 ? 2600 : strength >= 3 ? 2000 : 1400);

/**
 * Deadline for one twist, by strength. It has to scale WITH the token budget: the raised L5 budget
 * makes a legitimate reply take ~2 minutes on a local 9B model, so leaving the interactive 90 s
 * deadline in place just converted the truncation failure into a timeout failure — same silent
 * downgrade, different log line (observed live: `AI request timed out after 90000 ms`). Interview
 * start is already a long operation with the UI in a loading state; another minute for the variant
 * that IS the level's promise beats quietly serving the textbook problem. Light re-skins keep the
 * interactive deadline. The cap only bites when the model stalls, so 3 stalled retries bound the
 * worst case at ~9 minutes, and a normal bad roll (malformed JSON) still fails in seconds.
 */
const timeoutFor = (strength: number): number =>
  strength >= 3 ? Math.max(config.ai.chatTimeoutMs, 180_000) : config.ai.chatTimeoutMs;

/**
 * One generation attempt. Returns null on any failure so the caller can retry or fall back.
 *
 * Every rejection is logged with its reason. This used to fail silently, and the result was an L5
 * interview quietly serving the textbook problem with no way to tell whether the model had produced
 * junk, timed out, or been rejected by one of the gates below — the twist is three model calls deep
 * and none of them left a trace. When the feature degrades, the reason has to be visible.
 */
async function attemptTwist(
  user: string, originalName: string, minStrength: number,
): Promise<TwistedProblem | null> {
  const reject = (why: string, detail = '') => {
    console.warn(`[twist] rejected (${why}) for "${originalName}"${detail ? ` — ${detail}` : ''}`);
    return null;
  };
  try {
    const raw = await generate(SYS, user, {
      maxTokens: budgetFor(minStrength),
      // Variants should differ run to run; this is generative work, not extraction.
      temperature: 0.85,
      model: MODELS.gen,
      timeoutMs: timeoutFor(minStrength),
      json: true,
    });
    const j = parseJSON<any>(String(raw));
    const name = String(j?.name ?? '').trim();
    const statement = String(j?.statement ?? '').trim();
    // The reply tail is the diagnostic that matters: a truncated JSON ends mid-token, whereas a
    // model that answered in the wrong SHAPE ends cleanly. Without it the two are indistinguishable.
    if (!name) return reject('no title', `${String(raw).length} chars, ends: …${String(raw).slice(-90).replace(/\s+/g, ' ')}`);
    // A statement this thin is a relabelled sentence, not a problem: it will have dropped the
    // examples and constraints a candidate needs in order to actually solve anything. A real
    // statement with one worked example and a constraints block does not fit in 400 characters.
    if (statement.length < 400) return reject('statement too thin', `${statement.length} chars`);
    // Examples are what make a rewritten problem checkable — without one, neither the candidate
    // nor the interviewer can tell whether their reading of the twist is the intended one.
    if (!/example|input\s*[:=]/i.test(statement)) return reject('no worked example');
    // A model that "rewrote" the problem by handing back the original teaches nothing — and at L4/L5
    // it would misrepresent what the candidate is being tested on. Reject and fall back honestly.
    if (sameTitle(name, originalName)) return reject('title unchanged', name);
    // At MODERATE and above a pure rename is not a twist. The model sometimes announces exactly
    // that in `changed` ("renamed X to Y but kept the core algorithm"), which is a reliable
    // self-report of the failure — cheaper and more accurate than trying to diff the statements.
    const changed = String(j?.changed ?? '').trim();
    if (minStrength >= 2 && /\b(only|just|simply)?\s*(renam|reword|rephras|re-?skin)/i.test(changed)
        && /\b(kept|same|unchanged|identical)\b.*\b(algorithm|approach|solution|logic)\b/i.test(changed)) {
      return reject('self-reported rename only', changed.slice(0, 120));
    }
    return {
      name,
      statement: stripComplexityDemands(statement),
      changed,
      extension: String(j?.extension ?? '').trim(),
      basedOn: originalName,
    };
  } catch (e) {
    // provider down / timed out / unparseable → caller serves the original and says so
    return reject('call failed', (e as Error)?.message?.slice(0, 160) ?? String(e));
  }
}

/**
 * Generate a company-plausible problem from scratch, for a company with no tagged problems.
 *
 * This is the fallback the data cannot cover: GfG tags a few hundred companies, and a candidate
 * interviewing at one outside that set would otherwise get a generic problem labelled with a
 * company name it has nothing to do with. Grounding the model in that company's actual topic
 * emphasis and round structure produces something that would be unremarkable in their loop.
 *
 * Returns null when there is no profile for the company (the caller must then say it has no
 * company data rather than invent a house style), when the provider is heuristic, or on failure.
 */
export async function generateCompanyProblem(o: {
  company: string;
  styleBrief: string;
  spec: LevelSpec;
}): Promise<TwistedProblem | null> {
  if (!o.styleBrief) return null;
  if (getProvider().id === 'heuristic') return null;

  const difficulty = ['a straightforward warm-up', 'a phone-screen problem', 'a solid medium',
    'a hard, low-acceptance problem', 'a staff-level, multi-part problem'][o.spec.level - 1];

  const user = `${o.styleBrief}

Write ${difficulty} that this company could plausibly ask. It must be ORIGINAL — not a restatement
of a famous named problem. Follow every formatting rule from the system prompt, and remember: no
complexity requirements in the statement.`;

  for (let attempt = 0; attempt < 3; attempt++) {
    // No original title to collide with here, so pass a sentinel the guard can never match.
    // Generated from scratch, so there is no rename-only failure mode to guard against.
    const got = await attemptTwist(user, `__generated_for_${o.company}__`, 0);
    if (got) return { ...got, basedOn: `${o.company} interview patterns` };
  }
  return null;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');

/**
 * Reject only a title that is EFFECTIVELY the original — not one that merely contains it.
 *
 * A substring test looks right and is badly wrong: "Two Sums With Negative Values" and "Circular
 * Two Sum" are exactly the renamed variants we want, yet both contain "twosum". That test rejected
 * every good rewrite and silently turned the entire twist feature off, falling back to the textbook
 * problem while the UI still claimed a level-5 variant. Compare the normalised strings, and allow a
 * containment match only when the extra text is too short to be a real re-skin.
 */
function sameTitle(a: string, b: string): boolean {
  const x = norm(a), y = norm(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const [short, long] = x.length < y.length ? [x, y] : [y, x];
  // "Two Sum" -> "Two Sum II" is a rename in name only; "Two Sum" -> "Two Sums With Negative
  // Values" adds enough new framing to count as a variant.
  return long.includes(short) && long.length - short.length < 8;
}

/**
 * Last-ditch scrub of complexity demands the model was told not to write.
 *
 * The system prompt forbids them, but a 7B model asked to make a problem "harder" reaches for
 * "in O(1) extra space" reflexively — and that phrasing is exactly what the user called out as
 * unrealistic. Dropping the sentence is safe: these lines are always additive demands, never the
 * problem itself, and the efficiency conversation still happens through `extension`.
 */
export function stripComplexityDemands(statement: string): string {
  const COMPLEXITY = /\b(?:in|using|with|within)\s+O\s*\([^)]*\)|\bwithout\s+(?:using\s+)?(?:any\s+)?extra\s+(?:space|memory)\b|\bin\s+(?:constant|linear|logarithmic|sub-?linear)\s+(?:time|space|memory)\b/i;
  return statement
    .split('\n')
    .map((line) => {
      if (!COMPLEXITY.test(line)) return line;
      // Drop only the offending sentence, so a constraints bullet keeps its real constraints.
      const kept = line
        .split(/(?<=[.!?])\s+/)
        .filter((s) => !COMPLEXITY.test(s))
        .join(' ')
        .trim();
      return kept;
    })
    .filter((line, i, all) => line.trim() || (i > 0 && all[i - 1].trim()))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
