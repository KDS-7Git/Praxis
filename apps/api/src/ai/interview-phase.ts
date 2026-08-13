/**
 * Interview phase machine + topic ledger — the anti-stall half of interview mode.
 *
 * Why this module exists. The live interviewer used to have no notion of where in the round it
 * was: every turn rebuilt the same prompt, whose only forward pressure was a negative constraint
 * ("do not ask these last 4 questions again"). Nothing could ever declare a topic settled, so a
 * candidate who answered correctly got probed on the same edge case three turns running and never
 * reached the editor. Three separate defects fed that:
 *
 *   1. the prompt's action set was {probe, push} — "that is correct" was not a renderable output,
 *   2. the already-asked list truncated each prior turn to its first 160 chars, and since English
 *      lands the question in the trailing clause, it suppressed the wording and licensed the
 *      question (measured: two consecutive turns whose kept slice contained no '?' at all),
 *   3. there was no satisfaction criterion, no turn budget and no termination condition anywhere.
 *
 * Everything here is a pure function over plain data so the anti-stall invariants are unit-testable
 * without a provider — the same reason `levels.ts` is shaped this way. The state round-trips through
 * the client alongside the transcript (same lifetime, same threat model) and is re-validated
 * server-side on arrival: see `normalizeState` and `phaseFloor`, which together mean a dropped or
 * forged state cannot restart a round that is already underway.
 */

/** The shared examiner→speaker contract.
 *
 * It lives in this module rather than in `interview-examiner.ts` because the composition helpers
 * below (`composeTurn`, `fallbackTurn`) consume it while the examiner consumes `PhaseSpec` — and a
 * pure, dependency-free module is worth more than putting the type next to its producer. */
export interface Assessment {
  /** Whether the candidate's last answer is pinned down enough to be judged at all. */
  precision: 'precise' | 'ambiguous';
  /** The exact commitments they have not made yet. Drives the "pin them down" move. */
  missing: string[];
  verdict: 'correct' | 'partly-correct' | 'wrong' | 'unclear' | 'off-topic';
  /** What they genuinely got right, in their own terms. Never invented. */
  correct: string[];
  /** The single most important error, stated as a symptom. Never the fix. */
  flaw: string;
  /** A concrete input that breaks their algorithm. Required before any "wrong" verdict. */
  witness: { input: string; theirs: string; expected: string } | null;
  /** The actual walk the examiner performed. Demanding it is what forces simulation rather than a
   *  vibe: a model asked only for a verdict shrugs and says "unclear" on answers it could have
   *  checked in three steps. Never shown to the candidate. */
  trace: string;
  phaseSatisfied: boolean;
  settles: string[];
  opens: string[];
  note: string;
}

export type Phase = 'clarify' | 'approach' | 'complexity' | 'code' | 'dryrun' | 'wrapup';

export interface PhaseSpec {
  id: Phase;
  label: string;
  /** What the interviewer is trying to get out of this phase, in the interviewer's own words. */
  goal: string;
  /** The EXACT test for `phaseSatisfied`. Pasted verbatim into both the examiner and the speaker
   *  prompt, so the criterion the examiner applies is the criterion the speaker is told about. */
  satisfied: string;
  /** The question that OPENS this phase. Used by the fallback builder and as the advance nudge. */
  opener: string;
  /** Hard budget. On exhaustion the phase closes regardless of satisfaction — a too-short budget
   *  moves the interview on early, which is far less damaging than never moving on at all. */
  maxTurns: number;
  /** Whiteboard rounds get a smaller code budget: "write it" means pseudocode on the pad. */
  maxTurnsWhiteboard?: number;
}

export const PHASES: PhaseSpec[] = [
  {
    id: 'clarify', label: 'Clarify', maxTurns: 2,
    goal: 'Confirm they have read the problem correctly and know what they must return.',
    satisfied: 'The candidate has restated what the problem asks in their own words without misreading the input/output contract, or has asked a clarifying question that has now been answered.',
    opener: 'Before anything else: restate the problem back to me in your own words, including what you must return.',
  },
  {
    id: 'approach', label: 'Approach', maxTurns: 4,
    goal: 'Get an algorithm precise enough to implement, and the reasoning that chose it.',
    // This is the criterion whose absence produced the original bug: the candidate said "fast is k
    // ahead, loop till fast->next, return slow" — three statements whose correctness depends
    // entirely on where `fast` lands, which nobody ever pinned down. So the interviewer objected to
    // a reading the candidate may not have meant. Demanding the termination predicate and the
    // pointer relationship BY NAME is what makes that failure impossible.
    satisfied: 'The candidate has named a specific algorithm AND pinned down its concrete mechanics — for a loop, the exact termination predicate and the pointer/index relationship it maintains; for a recursion, the base case; for a data structure, what it stores and what it is keyed by; and the exact expression they return. Precise enough that you could implement it from their words alone with no choices left to you.',
    opener: 'Walk me through your algorithm, precisely enough that I could implement it from your words alone.',
  },
  {
    id: 'complexity', label: 'Complexity', maxTurns: 2,
    goal: 'Get the cost of THEIR approach, right, before any code exists.',
    satisfied: 'The candidate has stated the time AND space complexity of THEIR OWN approach, and that statement is correct for their approach — even if their approach is not the optimal one.',
    opener: "What's the time and space complexity of that approach?",
  },
  {
    id: 'code', label: 'Code', maxTurns: 6, maxTurnsWhiteboard: 3,
    goal: 'Get a working implementation of the approach they committed to.',
    satisfied: 'Code (or, on a whiteboard, pseudocode) exists that implements their stated approach end to end, including the boundary handling already discussed.',
    opener: 'Go ahead and write it.',
  },
  {
    id: 'dryrun', label: 'Dry run', maxTurns: 3,
    goal: 'Make them execute their own code and own the result.',
    satisfied: 'The candidate has traced their own code on at least one concrete input and, where an input was handed to them that breaks it, has either got the right answer on it or found their own bug.',
    opener: 'Trace your code on the smallest input you can think of and tell me exactly what it returns.',
  },
  {
    id: 'wrapup', label: 'Wrap-up', maxTurns: 2,
    goal: 'Close the round.',
    satisfied: 'Nothing left — the round is closing.',
    opener: "We're out of time on this one — given another ten minutes, what would you change?",
  },
];

const BY_ID = new Map<Phase, PhaseSpec>(PHASES.map((p) => [p.id, p]));
const FIRST = PHASES[0];
const LAST = PHASES[PHASES.length - 1];
const VERDICT_IDS = new Set(['correct', 'partly-correct', 'wrong', 'unclear', 'off-topic']);

export const phaseSpec = (p: Phase): PhaseSpec => BY_ID.get(p) ?? FIRST;
export const phaseIndexOf = (p: Phase): number => {
  const i = PHASES.findIndex((s) => s.id === p);
  return i < 0 ? 0 : i;
};
/** Whiteboard rounds get the smaller budget where one is declared. */
export const maxTurnsFor = (spec: PhaseSpec, mode: 'code' | 'whiteboard'): number =>
  (mode === 'whiteboard' && spec.maxTurnsWhiteboard) ? spec.maxTurnsWhiteboard : spec.maxTurns;

export interface IvState {
  phase: Phase;
  turnsInPhase: number;
  /** Every edge case / concern the interviewer has raised, and whether it is put to bed. A settled
   *  topic is never raised again in any wording; an unsettled one travels to the scorecard. */
  probed: { topic: string; settled: boolean }[];
  turns: number;
  /** The previous turn's verdict. Exists for one reason: two `unclear` verdicts in a row means the
   *  pin-down question did not work, and asking it a third time IS the bug this module exists to
   *  remove. See `escalateUnclear`. */
  lastVerdict?: Assessment['verdict'];
}

export const initialState = (): IvState => ({ phase: 'clarify', turnsInPhase: 0, probed: [], turns: 0 });

/**
 * Has the pin-down question already failed once?
 *
 * The examiner fails safe: when it cannot judge an answer it returns `unclear`, and the interviewer
 * then asks the candidate to commit to something specific rather than objecting on a guess. That is
 * right the first time. But a small local model can return `unclear` on an answer that was in fact
 * fully committed — and then the interviewer re-asks a question the candidate has just answered,
 * which is exactly the behaviour being fixed, merely relocated. So the second consecutive `unclear`
 * stops asking and makes the candidate trace their own algorithm instead: that produces a concrete
 * artefact both sides can read, and it cannot be a repeat.
 */
export const escalateUnclear = (state: IvState, verdict: Assessment['verdict']): boolean =>
  verdict === 'unclear' && state.lastVerdict === 'unclear';

/** Topic labels are model-authored free text; collapse them so `k > n` and `K > N!!` are one slug. */
export const slugTopic = (s: unknown): string =>
  String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);

const clampInt = (n: unknown, lo: number, hi: number): number =>
  Math.max(lo, Math.min(hi, Math.floor(Number(n) || 0)));

/**
 * The anti-regression floor.
 *
 * The state travels through the client, so it can arrive dropped (cleared localStorage) or edited.
 * Neither may rewind a round that has visibly happened — otherwise the interview restarts from
 * "clarify" mid-conversation, which is the exact symptom this whole module exists to remove. The
 * transcript is the one witness the client cannot lie about without also deleting its own history,
 * so the floor is derived from it: roughly one phase per four interviewer turns.
 */
export const phaseFloor = (transcript: { role: string }[] | undefined): number => {
  const turns = (transcript || []).filter((m) => m?.role === 'assistant').length;
  return Math.min(PHASES.length - 1, Math.floor(turns / 4));
};

/** Fold model-authored settles/opens into the ledger. `settled: true` wins on collision — a topic
 *  that has genuinely been put to bed does not reopen because a later turn mentioned it again. */
export function mergeProbed(
  probed: { topic: string; settled: boolean }[],
  settles: unknown[] = [],
  opens: unknown[] = [],
): { topic: string; settled: boolean }[] {
  const out = new Map<string, boolean>();
  for (const p of probed || []) {
    const t = slugTopic(p?.topic);
    if (t) out.set(t, out.get(t) || !!p?.settled);
  }
  for (const o of opens || []) {
    const t = slugTopic(o);
    if (t && !out.has(t)) out.set(t, false);
  }
  for (const s of settles || []) {
    const t = slugTopic(s);
    if (t) out.set(t, true);
  }
  return [...out.entries()].slice(0, 24).map(([topic, settled]) => ({ topic, settled }));
}

/** Validate whatever the client sent. Never trust it; never let it rewind the round. */
export function normalizeState(raw: unknown, transcript?: { role: string }[]): IvState {
  const r = (raw ?? {}) as Partial<IvState>;
  const asked = String((r as any).phase ?? '') as Phase;
  const wanted = BY_ID.has(asked) ? phaseIndexOf(asked) : 0;
  const idx = Math.max(wanted, phaseFloor(transcript));
  const lv = String((r as any).lastVerdict ?? '');
  return {
    phase: PHASES[Math.min(idx, PHASES.length - 1)].id,
    turnsInPhase: clampInt(r.turnsInPhase, 0, 12),
    turns: clampInt(r.turns, 0, 60),
    probed: mergeProbed(Array.isArray(r.probed) ? r.probed as any : []),
    lastVerdict: VERDICT_IDS.has(lv) ? lv as Assessment['verdict'] : undefined,
  };
}

/**
 * Is this phase actually finished?
 *
 * This is the requirement that has to be code rather than prompt text: a wrong or flawed answer can
 * never close a phase on satisfaction, no matter what the examiner claims, because the failure being
 * fixed is precisely an interviewer that waves a broken answer through. Only the budget may close a
 * phase over a bad answer — and when it does, the topic stays on the ledger unsettled and reaches
 * the scorecard, so the error is recorded rather than lost.
 */
export const isSatisfied = (a: Pick<Assessment, 'phaseSatisfied' | 'verdict' | 'flaw'>): boolean =>
  !!a.phaseSatisfied && (a.verdict === 'correct' || (a.verdict === 'partly-correct' && !a.flaw));

export interface Advance {
  state: IvState;
  /** The phase the interviewer is speaking IN on this turn's next question. */
  spec: PhaseSpec;
  /** The phase the turn being generated belongs to (before any advance). */
  prevSpec: PhaseSpec;
  advanced: boolean;
  forcedByBudget: boolean;
}

/** Advance on satisfaction, or on budget exhaustion. Never backwards; `wrapup` is terminal. */
export function advancePhase(state: IvState, o: { satisfied: boolean; mode: 'code' | 'whiteboard' }): Advance {
  const prevSpec = phaseSpec(state.phase);
  const idx = phaseIndexOf(state.phase);
  const spent = state.turnsInPhase + 1;
  const budgetOut = spent >= maxTurnsFor(prevSpec, o.mode);
  const terminal = prevSpec.id === LAST.id;
  const advanced = !terminal && (o.satisfied || budgetOut);
  const nextIdx = advanced ? Math.min(idx + 1, PHASES.length - 1) : idx;
  return {
    prevSpec,
    spec: PHASES[nextIdx],
    advanced,
    forcedByBudget: advanced && !o.satisfied,
    state: {
      phase: PHASES[nextIdx].id,
      turnsInPhase: advanced ? 0 : spent,
      turns: Math.min(60, state.turns + 1),
      probed: state.probed,
      lastVerdict: state.lastVerdict,
    },
  };
}

/**
 * One question per turn, enforced deterministically.
 *
 * The prompt asks for one; a small model reliably tacks on "Also, how would you…", which is half of
 * why the original round felt like an interrogation. Question marks inside backticks are code
 * (`a?b:c`, a shell glob) and do not count.
 */
export function oneQuestion(text: string): string {
  const s = String(text ?? '').trim();
  let tick = false;
  let first = -1;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '`') { tick = !tick; continue; }
    if (c === '?' && !tick) {
      if (first < 0) first = i;
      else return s.slice(0, first + 1).trim();
    }
  }
  return s;
}

/**
 * Strip any sentence that leaks the machinery to the candidate.
 *
 * The speaker's prompt says the examiner's judgement is private and must never be quoted. It leaked
 * anyway on the first live round — "Since the examiner could not pin down your answer, commit
 * to…" — which tells the candidate there is a second model grading them, and reads as the
 * interviewer blaming a colleague. A prompt cannot be relied on for a confidentiality boundary, so
 * this removes the sentence rather than asking nicely. Kept narrow: only sentences that name the
 * internals, so ordinary speech is never mangled.
 */
const LEAKS = /\b(examiner|judgement of the message|round state|your move|phase \d\s*\/\s*\d|turn \d+ of \d+|settled\s*[—-]\s*never raise|witness (?:input|line))\b/i;
export function stripPrivate(text: string): string {
  const s = String(text ?? '').trim();
  if (!LEAKS.test(s)) return s;
  const kept = s.split(/(?<=[.!?])\s+/).filter((sentence) => !LEAKS.test(sentence));
  return kept.join(' ').replace(/\s+/g, ' ').trim();
}

/**
 * Technique names the interviewer must never introduce.
 *
 * The speaker's context names the solution twice over — `keyInsight` ("the unlocking idea, NEVER
 * state it") and the problem's official topic tags, which for Two Sum literally read "Array, Hash
 * Table". The only thing standing between that context and the candidate was prompt text, and the
 * hint move invites the model to be "leading" — the precise situation the file's own comments admit
 * a 7–9B model does not survive. Same lesson as stripPrivate: a confidentiality boundary cannot
 * rest on a prompt.
 *
 * The enforced property is deliberately blunt: the interviewer may not NAME a technique the
 * candidate has not already named (or that the problem's own public text names — a problem titled
 * "Implement Queue using Stacks" makes "stack" fair game). Pointing at a property — "what happens
 * if you walk the list twice?" — passes; naming the move — "try two pointers" — does not, whether
 * or not it is the right move, because a wrong technique named with an interviewer's authority
 * derails the round just as surely as the right one ends it.
 *
 * Families, not words: the candidate saying "hash map" unlocks "hash table" — same idea, either
 * spelling. Matching is on normalized text (lowercase, hyphens to spaces) with word boundaries, so
 * "dp" never fires inside another word.
 */
const TECH_FAMILIES: string[][] = [
  ['two pointers', 'two pointer'],
  ['fast and slow pointers', 'slow and fast pointers', 'fast slow pointers', 'tortoise and hare', 'cycle detection', "floyd's"],
  ['hash table', 'hash map', 'hashmap', 'hash set', 'hashset', 'hashing'],
  // Its own family, NOT a hash synonym: "a dictionary of words" in a statement (Word Break) must
  // unlock only the word "dictionary", never license "hash table" through family membership.
  ['dictionary', 'dict'],
  ['sliding window'],
  ['binary search', 'bisect'],
  ['dynamic programming', 'dp', 'memoization', 'memoize', 'tabulation'],
  ['prefix sum', 'prefix sums', 'cumulative sum', 'running sum'],
  ['monotonic stack', 'monotonic queue', 'monotonic deque'],
  ['heap', 'priority queue', 'min heap', 'max heap'],
  ['breadth first', 'bfs'],
  ['depth first', 'dfs'],
  ['union find', 'disjoint set', 'dsu'],
  ['topological sort', 'topological order', 'topo sort'],
  ['dijkstra'], ['bellman ford'], ['floyd warshall'], ["kadane's", 'kadane'],
  ['trie', 'prefix tree'],
  ['segment tree'], ['fenwick tree', 'binary indexed tree'],
  ['backtracking', 'backtrack'],
  ['divide and conquer'],
  ['quickselect', 'quick select'],
  ['reservoir sampling'],
  ['bitmask', 'bit manipulation'],
  ['greedy'],
  ['sort the array', 'sort the list', 'sort first', 'sorting first', 'sort them first'],
  ['stack'], ['deque', 'double ended queue'],
  ['recursion', 'recursive', 'recursively', 'recurse'],
  ['rolling hash', 'rabin karp'], ['kmp', 'z function'],
  ['sweep line', 'line sweep'],
  ['binary lifting'], ['matrix exponentiation'],
  ['xor'],
];

// "call stack", "stack space" and kin are complexity-talk about the candidate's own approach, not a
// data-structure suggestion — scrubbed before matching so the 'stack' family cannot fire on them.
const normTech = (s: unknown): string =>
  ` ${String(s ?? '').toLowerCase().replace(/[-_/]+/g, ' ').replace(/\s+/g, ' ')} `
    .replace(/\b(?:call|recursion|function) stack\b/g, ' ')
    .replace(/\bstack (?:space|depth|overflow|trace|frames?)\b/g, ' ');
// Optional plural, so a statement saying "two stacks" unlocks what a reply calls "a stack".
const hasTerm = (norm: string, term: string): boolean =>
  new RegExp(`(?<![a-z0-9])${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:e?s)?(?![a-z0-9])`).test(norm);

/** Family heads (first member) of every technique the text names. */
export function namedTech(text: string): string[] {
  const norm = normTech(text);
  return TECH_FAMILIES.filter((f) => f.some((t) => hasTerm(norm, t))).map((f) => f[0]);
}

/**
 * Techniques the reply names that neither the candidate nor the problem's public text has named.
 * `publicText` is everything the candidate can already see or has said: the statement, the problem
 * name, and their own messages — NOT past interviewer turns, which would let one leak launder the
 * next.
 */
export function leakedTech(reply: string, publicText: string): string[] {
  const said = new Set(namedTech(publicText));
  return namedTech(reply).filter((t) => !said.has(t));
}

/** Drop every sentence that names a leaked technique. '' when nothing safe remains — the caller
 *  must then serve its fallback line rather than an empty interviewer turn. */
export function redactTech(text: string, leaks: string[]): string {
  if (!leaks.length) return String(text ?? '').trim();
  const families = TECH_FAMILIES.filter((f) => leaks.includes(f[0]));
  const dirty = (sentence: string) => {
    const norm = normTech(sentence);
    return families.some((f) => f.some((t) => hasTerm(norm, t)));
  };
  return String(text ?? '').trim().split(/(?<=[.!?])\s+/).filter((s) => !dirty(s))
    .join(' ').replace(/\s+/g, ' ').trim();
}

/** ack + exactly one question. Back-fills the ack from the examiner's own credit list when the
 *  model omits it, so "acknowledge what they got right" holds even on a lazy generation. */
export function composeTurn(ack: unknown, question: unknown, a: Pick<Assessment, 'correct'>): string {
  const q = stripPrivate(oneQuestion(String(question ?? '')));
  let head = stripPrivate(String(ack ?? '').trim());
  if (!head && a.correct?.length) head = `That part is right: ${a.correct[0]}.`;
  return [head, q].filter(Boolean).join(' ').trim();
}

/**
 * The provider-outage line, made phase- and verdict-aware.
 *
 * The old canned fallback was a single fixed string — "What's the time and space complexity of that,
 * and how would you handle the tricky cases (empty input, duplicates, overflow)?" — which is itself
 * an unacknowledging two-part edge-case question. It fired on every hiccup and was indistinguishable
 * in the UI from the interviewer ignoring the candidate, so an outage looked exactly like the bug.
 * Every branch below is phase-relative and carries at most one question.
 */
export function fallbackTurn(a: Assessment, spec: PhaseSpec, next: PhaseSpec, closing: boolean, escalate = false): string {
  const credit = a.correct?.[0];
  if (escalate) {
    return `${credit ? `The ${credit} part is clear. ` : ''}Rather than me asking again — walk your own algorithm through a 5-node list step by step and tell me the value it returns.`;
  }
  if (a.precision === 'ambiguous' || a.verdict === 'unclear') {
    const one = a.missing?.[0] || 'the exact condition your loop stops on, and what you return';
    return `Before I push on any of that, commit to one thing for me: ${one}?`;
  }
  if (a.witness?.input) {
    return `${credit ? `The ${credit} part holds. ` : ''}Trace it for me on ${a.witness.input} — what does your algorithm return there?`;
  }
  if (a.verdict === 'correct') {
    return closing
      ? `${credit ? `Good — ${credit} is right. ` : 'Good. '}${next.opener}`
      : `That part holds. ${spec.opener}`;
  }
  return spec.opener;
}
