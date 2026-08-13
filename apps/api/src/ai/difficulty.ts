/**
 * Difficulty calibration for AI-Studio generation.
 *
 * Difficulty used to reach every generator as one raw adjective — "Create a advanced exercise",
 * "difficulty: hard" — and a small local model reads an adjective as a vibe. The result was the
 * complaint this module answers: "hard" lessons that were beginner lessons with longer words,
 * "advanced" quizzes with one obviously-wrong distractor, "hard" code exercises whose reference
 * solution was a for-loop. Difficulty has to arrive as DEMANDS — what the content must require of
 * the learner — or it does not survive contact with the model.
 *
 * Four bands, not six labels: the UI's beginner/easy, intermediate/medium and advanced/hard pairs
 * are synonyms and collapse to one band each, plus `expert` above them all ("up to and beyond" is
 * the ask, so there is a beyond). The band is also what gets STORED, so a filter on difficulty
 * matches what the user picked regardless of which synonym they picked it under.
 */

export type DiffBand = 'beginner' | 'intermediate' | 'advanced' | 'expert';

const BAND: Record<string, DiffBand> = {
  beginner: 'beginner', easy: 'beginner', basic: 'beginner',
  intermediate: 'intermediate', medium: 'intermediate', moderate: 'intermediate',
  advanced: 'advanced', hard: 'advanced', difficult: 'advanced',
  expert: 'expert', elite: 'expert', extreme: 'expert', insane: 'expert',
};

export const diffBand = (d: unknown): DiffBand => BAND[String(d ?? '').trim().toLowerCase()] ?? 'beginner';

/** Word budget for a generated lesson. An advanced treatment does not fit in a beginner's 300
 *  words — holding length constant while raising difficulty is how "hard" lessons came out shallow. */
export const lessonWords = (b: DiffBand): [number, number] =>
  b === 'expert' ? [800, 1200] : b === 'advanced' ? [600, 900] : b === 'intermediate' ? [450, 700] : [300, 500];

/** What a LESSON at this band must demand of its reader. */
const LESSON_BRIEF: Record<DiffBand, string> = {
  beginner:
    'BEGINNER calibration: one concept, built from intuition before any terminology. Define every '
    + 'term at first use. The code example must run as shown and do the simplest honest version of '
    + 'the idea. End with the single most common mistake a newcomer makes.',
  intermediate:
    'INTERMEDIATE calibration: assume the basics and do not re-teach them. Compose the topic with '
    + 'one adjacent idea the reader already knows, show where the naive version breaks, and fix it. '
    + 'The code example must be realistic, not a toy. Name the trade-off the reader is accepting.',
  advanced:
    'ADVANCED calibration: this must read like it was written for someone who already uses the '
    + 'topic and wants mastery. Center a non-obvious property, invariant or failure mode — not the '
    + 'definition. Include a worked example where the obvious approach gives the WRONG answer and '
    + 'show why, with the complexity or correctness argument spelled out. No paragraph may be '
    + 'something an intermediate reader already knows.',
  expert:
    'EXPERT calibration: write at the level of a specialist teaching specialists. Take one hard '
    + 'edge of the topic — an adversarial input, a subtle invariant, an interaction between two '
    + 'mechanisms — and drive it to the bottom: proof-level reasoning, the precise conditions under '
    + 'which the standard technique fails, and what replaces it there. Include one exercise for the '
    + 'reader whose answer is NOT in the text and genuinely requires the material to solve.',
};

/** What a QUIZ/PRACTICE question at this band must test, and what its distractors must encode. */
const QUESTION_BRIEF: Record<DiffBand, string> = {
  beginner:
    'BEGINNER calibration: each question tests whether one concept is understood, not memorised '
    + 'trivia. Distractors are common genuine confusions, never absurd throwaways.',
  intermediate:
    'INTERMEDIATE calibration: each question requires APPLYING the concept to a small concrete '
    + 'case — the reader should need to think through the case, not recognise a phrase. Every '
    + 'distractor is the answer someone gets by making one specific, nameable mistake.',
  advanced:
    'ADVANCED calibration: each question requires multi-step reasoning — tracing code, composing '
    + 'two concepts, or spotting the edge case where the standard rule fails. At least one question '
    + 'must present a plausible-looking claim that is subtly false. Distractors must be near-misses '
    + 'a competent practitioner could reach; if the right answer can be picked by eliminating '
    + 'obviously silly options, the question has failed its band.',
  expert:
    'EXPERT calibration: each question is a small proof or refutation — "which of these inputs '
    + 'breaks this", "which invariant makes this safe", "what is the tightest bound". The reader '
    + 'must construct or trace a counterexample to answer. A question answerable from familiarity '
    + 'alone, without working anything out, has failed its band.',
};

/** What a CODE EXERCISE at this band must require of its solver. */
const EXERCISE_BRIEF: Record<DiffBand, string> = {
  beginner:
    'BEGINNER calibration: straight-line logic — reading input, a loop, a condition. The point is '
    + 'fluency, not cleverness.',
  intermediate:
    'INTERMEDIATE calibration: the task needs a real data structure (map, set, sorting, two '
    + 'pointers) chosen by the solver. State constraints that make a brute-force loop feel wasteful '
    + 'even if it passes.',
  advanced:
    'ADVANCED calibration: the task must have genuine algorithmic content — the naive approach must '
    + 'be clearly too slow for the stated constraints, and the intended solution must need an actual '
    + 'idea (binary search on the answer, DP, greedy with a proof, graph traversal). State '
    + 'constraints explicitly (e.g. n up to 2*10^5) so the required complexity is unambiguous. A '
    + 'task solvable by the obvious O(n^2) loop within the constraints has failed its band.',
  expert:
    'EXPERT calibration: a problem a strong competitive programmer would slow down for. Combine two '
    + 'techniques, or one technique under an adversarial twist. Constraints must rule out every '
    + 'shortcut, and the statement must be precise enough to defend edge cases (empty input, '
    + 'extremes, ties). The reference solution should be genuinely non-trivial.',
};

/** What a LAB at this band must demand of the attacker. */
const LAB_BRIEF: Record<DiffBand, string> = {
  beginner:
    'BEGINNER calibration: one vulnerability, directly reachable, findable with the obvious probe. '
    + 'The learning is in recognising the class, not in the hunt.',
  intermediate:
    'INTERMEDIATE calibration: the vulnerability is real but not on the surface — it needs '
    + 'enumeration or a second look (a non-default route, a parameter that only misbehaves on '
    + 'certain values). One deliberate dead end is fair.',
  advanced:
    'ADVANCED calibration: exploitation must be a chain, not a shot — discovery, then a pivot or '
    + 'bypass (a filter to evade, an encoding to notice, two weaknesses that only pay off '
    + 'combined). A lab solved by pasting the first classic payload has failed its band.',
  expert:
    'EXPERT calibration: hardened surface, realistic noise, and a chain with at least one '
    + 'non-obvious link — a race, a second-order effect, or an implicit trust boundary crossed. '
    + 'Everything must still be automatable: the validator has to prove it end to end.',
};

const KIND_BRIEFS = {
  lesson: LESSON_BRIEF, question: QUESTION_BRIEF, exercise: EXERCISE_BRIEF, lab: LAB_BRIEF,
} as const;

export type DiffKind = keyof typeof KIND_BRIEFS;

/** The calibration paragraph for this kind at this difficulty — what the content must DEMAND. */
export function diffBrief(kind: DiffKind, difficulty: unknown): string {
  return KIND_BRIEFS[kind][diffBand(difficulty)];
}
