/**
 * Interview levels (L1–L5) and the problem variants they imply.
 *
 * Two separate jobs ride on one number, and conflating them is what made interviews feel basic:
 *
 *  1. SELECTION — which problem gets asked. A level raises the difficulty band AND, where the
 *     platform publishes it, prefers a LOW acceptance rate. Acceptance is the honest signal:
 *     a "Medium" only 28% of attempts solve is a problem whose obvious idea fails, which is
 *     precisely what a senior round is for. The difficulty label alone cannot express that.
 *
 *  2. TWIST — how far the problem is rewritten so a memorised solution does not transfer.
 *     Levels 2+ ask a model to produce a genuine VARIANT: changed framing, changed constraints,
 *     a changed question about the same underlying structure.
 *
 * On what a twist must NOT be: bolting a complexity budget onto the statement ("now do it in O(1)
 * extra space") is not a twist. No interviewer hands you that in the problem text — they ask the
 * question and let the constraints do the work, or they raise it as a follow-up once you have
 * committed to an approach. A twist changes the PROBLEM; the complexity conversation is the
 * interviewer's to have out loud, which is why the follow-up lives in `extension` and reaches the
 * candidate through dialogue, never through the printed statement.
 */

/** The five levels. `band` names code_exercises.difficulty values, hardest-preference first. */
export interface LevelSpec {
  level: number;
  label: string;
  /** Preferred code_exercises.difficulty bands, best first. */
  bands: string[];
  /** Prefer problems at or below this accepted-share (0–100). null = do not filter on it. */
  maxAcceptance: number | null;
  /** LeetCode difficulty buckets to draw from, best first. */
  lcDifficulty: ('EASY' | 'MEDIUM' | 'HARD')[];
  /** Codeforces/AtCoder rating offset applied to the learner's own rating. */
  ratingBoost: number;
  /** How hard to rewrite the problem. 0 = serve it exactly as written. */
  twist: 0 | 1 | 2 | 3 | 4;
  /** One line shown to the candidate in the pre-flight brief. */
  blurb: string;
}

export const LEVELS: LevelSpec[] = [
  {
    level: 1, label: 'L1 — Warm-up', bands: ['beginner', 'intermediate'],
    maxAcceptance: null, lcDifficulty: ['EASY'], ratingBoost: -200, twist: 0,
    blurb: 'A clean, well-known problem, asked exactly as written. Good for a first run.',
  },
  {
    level: 2, label: 'L2 — Screening', bands: ['intermediate', 'beginner'],
    maxAcceptance: null, lcDifficulty: ['EASY', 'MEDIUM'], ratingBoost: 0, twist: 1,
    blurb: 'Phone-screen calibre, lightly reworded so a memorised answer does not just fall out.',
  },
  {
    level: 3, label: 'L3 — Standard', bands: ['intermediate', 'advanced'],
    maxAcceptance: 55, lcDifficulty: ['MEDIUM'], ratingBoost: 200, twist: 2,
    blurb: 'A solid medium with one constraint changed — the textbook approach needs adapting.',
  },
  {
    level: 4, label: 'L4 — Senior', bands: ['advanced', 'intermediate'],
    maxAcceptance: 42, lcDifficulty: ['MEDIUM', 'HARD'], ratingBoost: 400, twist: 3,
    blurb: 'Hard, low-acceptance problems, reframed enough that the naive algorithm breaks.',
  },
  {
    level: 5, label: 'L5 — Staff', bands: ['advanced'],
    maxAcceptance: 35, lcDifficulty: ['HARD'], ratingBoost: 600, twist: 4,
    blurb: 'The hardest, least-solved problems, restructured — plus a follow-up extension mid-round.',
  },
];

export const DEFAULT_LEVEL = 3;

/** Coerce anything a client sends into a real level. Unknown/garbage → the default, never a throw. */
export function toLevel(v: unknown): number {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n >= 1 && n <= 5 ? n : DEFAULT_LEVEL;
}

export function levelSpec(v: unknown): LevelSpec {
  return LEVELS[toLevel(v) - 1];
}

/**
 * Rank problems for a level: least-accepted first when the platform publishes acceptance, and
 * unknown-acceptance problems last rather than first.
 *
 * Sorting `null` as if it were 0 would rank every Codeforces/AtCoder problem (which publish no
 * rate at all) above every genuinely-hard LeetCode one — "no data" would masquerade as "hardest".
 */
export function byHardness<T extends { acceptance?: number | null }>(rows: T[]): T[] {
  return [...rows].sort((a, b) => {
    const x = a.acceptance ?? Number.POSITIVE_INFINITY;
    const y = b.acceptance ?? Number.POSITIVE_INFINITY;
    return x - y;
  });
}

/**
 * Narrow a candidate list to the level's acceptance ceiling, but never to nothing: if no problem
 * is that hard, the ceiling is advisory and the hardest available set is returned instead. An
 * interview that fails to start is worse than one that is a little easier than requested.
 */
export function preferHard<T extends { acceptance?: number | null }>(rows: T[], spec: LevelSpec): T[] {
  if (!rows.length) return rows;
  if (spec.maxAcceptance == null) return rows;
  const known = rows.filter((r) => r.acceptance != null);
  const hard = known.filter((r) => (r.acceptance as number) <= spec.maxAcceptance!);
  if (hard.length) return hard;
  // Nothing met the bar. Prefer the hardest KNOWN problems; fall back to everything when the
  // platform publishes no acceptance data at all (CF/AtCoder), where rating already did the work.
  return known.length ? byHardness(known).slice(0, Math.max(3, Math.ceil(known.length / 3))) : rows;
}
