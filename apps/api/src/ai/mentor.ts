import { createHash } from 'node:crypto';
import { query } from '../db.js';
import { upsert, upsertNothing, D } from '../dialect.js';
import { getProvider, chatWithFallback, type ChatMessage } from './provider.js';
import { genJSON } from './generation.js';
import { adapters } from '../integrations/registry.js';
import type { ProblemMeta } from '../integrations/adapter.js';
import {
  canonicalTag, cfProblemset, atcoderProblemset, lcProblemsByTopic, gfgProblemsByCategory,
  lcTopicFor, gfgCategoryFor, normalizeProblemId, UNTAGGED_TAG, NON_TOPIC_TAGS, isSuggestable,
  type CandidateProblem,
} from './problemsets.js';
import { getSettings } from '../settings.js';
import { MASTER_TOPICS } from './topics.js';
import { getTopicStats, getUntaggedStats, staleness, humanDays } from './decay.js';

// ── Learner profile ──────────────────────────────────────────────────────────
export interface LearnerProfile {
  strong: { topic: string; solved: number; attempts?: number; score: number }[];
  weak: { topic: string; solved: number; attempts?: number; score: number }[];
  totalSolved: number;
  cfRating: number | null;
  dueRevisions: number;
  /** Submissions excluded from every topic aggregate because their problem has no tags. */
  untagged: { platform: string; submissions: number; problems: number }[];
  summary: string;
}

/**
 * Minimum attempted problems before a topic may be called a weakness.
 *
 * `score` is a ratio with no sample-size term, so simply reversing the score order selected the
 * SMALLEST samples: every "area to grow" the mentor named had exactly one solve — a topic the
 * user touched once, not one they are bad at. Five is the smallest sample where the ratio has
 * enough resolution to mean anything (20% granularity) and it sits alongside the existing
 * `subs >= 3` acceptance-rate guard in computeWeaknesses without silencing genuinely thin data:
 * a topic under the threshold is not "strong", it is simply not yet evidence either way.
 */
const MIN_ATTEMPTS_FOR_WEAK = 5;

export async function getLearnerProfile(userId: number): Promise<LearnerProfile> {
  const mastery = await query<{ topic: string; solved: number; attempts: number; score: number }>(
    'select topic, solved, attempts, score from mastery where user_id=$1 order by score desc', [userId],
  );
  // updateMastery now writes canonical slugs, but historical rows (and any row written by an
  // older build) may still be raw — canonicalise + merge here so this never regresses.
  const byCanon = new Map<string, { topic: string; solved: number; attempts: number; score: number }>();
  for (const r of mastery.rows) {
    const canon = canonicalTag(r.topic);
    if (!canon || NON_TOPIC_TAGS.has(canon) || NON_TOPIC_TAGS.has(r.topic.toLowerCase())) continue;
    const cur = byCanon.get(canon);
    if (!cur) { byCanon.set(canon, { topic: canon, solved: Number(r.solved), attempts: Number(r.attempts), score: Number(r.score) }); continue; }
    cur.solved += Number(r.solved); cur.attempts += Number(r.attempts);
    cur.score = Math.max(cur.score, Number(r.score));
  }
  const rows = [...byCanon.values()].sort((a, b) => b.score - a.score);
  const strong = rows.filter((r) => r.score >= 0.5).slice(0, 6);
  const weak = rows
    .filter((r) => r.solved > 0 && r.attempts >= MIN_ATTEMPTS_FOR_WEAK)
    .sort((a, b) => a.score - b.score)
    .slice(0, 6);
  const solvedRes = await query<{ n: number }>(
    `select count(distinct concat(platform,':',platform_problem_id)) as n
       from submissions where user_id=$1 and verdict='OK'`, [userId]);
  const cf = await query<{ rating: number | null }>(
    `select rating from platform_accounts where user_id=$1 and platform='codeforces'`, [userId]);
  const due = await query<{ n: number }>(
    `select count(*) as n from srs_state where user_id=$1 and due_at <= now()`, [userId]);
  const untagged = await getUntaggedStats(userId).catch(() => [] as Awaited<ReturnType<typeof getUntaggedStats>>);

  const strongList = strong.map((s) => s.topic).join(', ') || 'still forming';
  const weakList = weak.map((s) => s.topic).join(', ') || 'not enough data yet';
  return {
    strong, weak,
    totalSolved: Number(solvedRes.rows[0].n),
    cfRating: cf.rows[0]?.rating ?? null,
    dueRevisions: Number(due.rows[0].n),
    untagged,
    summary: `You have solved ${solvedRes.rows[0].n} problems. Strongest areas: ${strongList}. ` +
      `Areas to grow: ${weakList}. ${Number(due.rows[0].n)} revisions are due.`,
  };
}

// ── Authenticity ("was this solve genuinely earned?") ────────────────────────
/**
 * Looks at every problem the user SUBMITTED code for and judges whether the solve
 * looks earned, combining:
 *  - mentor involvement: an explicit reveal (L5) or deep hints (L3/L4) before the AC,
 *  - the user's skill level: first-try ACs far above their rating, especially in
 *    topics where their mastery is still weak, suggest a copied/peeked solution.
 * Flagged problems are seeded into the spaced-repetition queue for genuine revision.
 */
export async function computeAuthenticity(userId: number): Promise<number> {
  const cf = await query<{ rating: number | null }>(
    `select rating from platform_accounts where user_id=$1 and platform='codeforces'`, [userId]);
  const userRating = cf.rows[0]?.rating ?? 1500;

  const masteryRes = await query<{ topic: string; score: number }>(
    'select topic, score from mastery where user_id=$1', [userId]);
  const mastery = new Map(masteryRes.rows.map((r) => [r.topic, Number(r.score)]));
  const tagMastery = (tags: string[]) => {
    const scores = tags.map((t) => mastery.get(t)).filter((s): s is number => s != null);
    return scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : 0;
  };

  // Deepest hint level the mentor gave per problem (before/while they solved it).
  const evs = await query<{ platform: string; problem_id: string; maxlev: number }>(
    `select platform, problem_id, max(hint_level) as maxlev
       from mentor_events where user_id=$1 group by platform, problem_id`, [userId]);
  const hintLevel = new Map(evs.rows.map((r) => [`${r.platform}:${r.problem_id}`, Number(r.maxlev)]));

  // First submission + attempts + solved flag per submitted problem.
  const rows = await query<{ platform: string; pid: string; first_verdict: string; attempts: string; solved: number; rating: number | null; tags: string[] | null }>(
    `with ordered as (
        select s.platform, s.platform_problem_id as pid, s.verdict, s.submitted_at,
               row_number() over (partition by s.platform, s.platform_problem_id order by s.submitted_at) as rn,
               count(*) over (partition by s.platform, s.platform_problem_id) as attempts,
               max(case when s.verdict='OK' then 1 else 0 end) over (partition by s.platform, s.platform_problem_id) as solved
          from submissions s where s.user_id=$1)
     select o.platform, o.pid, o.verdict as first_verdict, o.attempts as attempts, o.solved,
            p.rating, p.tags
       from ordered o
       join problems p on p.platform=o.platform and p.platform_problem_id=o.pid
      where o.rn=1`,
    [userId],
  );
  let flagged = 0;
  for (const r of rows.rows) {
    if (!Number(r.solved)) continue; // only judge problems they actually got accepted
    const key = `${r.platform}:${r.pid}`;
    const lev = hintLevel.get(key) ?? -1;
    const firstTryAC = r.first_verdict === 'OK' && Number(r.attempts) === 1;
    const gap = r.rating != null ? r.rating - userRating : null;
    const skill = tagMastery(r.tags ?? []);

    let reason: string | null = null;
    if (lev >= 5) reason = 'revealed_solution';
    else if (lev >= 3) reason = 'assisted_solve'; // solved only after deep hints / bug-spotting
    else if (firstTryAC && gap != null && gap > 400) reason = 'suspected_peek';
    else if (firstTryAC && gap != null && gap > 250 && skill < 0.25) reason = 'suspected_peek'; // above level AND weak topic
    // A problem you got accepted only after several failed submissions is a
    // genuine weakness you fought through — a first-solve-after-a-struggle. The
    // user asked for exactly this: these MUST come back as a revision, because a
    // hard-won solve is the most likely to slip. (Problems you never solved stay
    // out of the revision queue by design — you can't revise what you can't yet
    // do; they surface as weaknesses/suggestions instead.)
    else if (!firstTryAC && Number(r.attempts) >= 3) reason = 'hard_won';
    if (!reason) continue;

    await query(
      `insert into srs_state (user_id, item_type, item_id, due_at, reason)
       values ($1,'problem',$2, ${D.intervalAhead(reason === 'suspected_peek' ? 1 : 2, 'day')}, $3)
       ${upsertNothing('user_id, item_type, item_id', 'user_id')}`,
      [userId, key, reason],
    );
    flagged++;
  }
  return flagged;
}

// ── Hint engine (L0–L5) ──────────────────────────────────────────────────────
const LEVEL_GOAL = [
  'Reframe the problem in plain terms and restate the constraints. Do NOT hint at the approach.',
  'Point only at the *family* of ideas this problem belongs to (e.g. "monotonic stack shape"). No algorithm.',
  'Nudge toward the right data structure or invariant. Still no full algorithm.',
  'Give the algorithm skeleton at a high level; leave the logic for them to fill in.',
  "Look at THEIR code and point at the specific bug or missing case. Do not rewrite it for them.",
  'Provide the full worked solution. (This is a gated reveal.)',
];

function heuristicHint(level: number, problem: { name: string | null; rating: number | null; tags: string[] }, code?: string): string {
  const tags = problem.tags.length ? problem.tags.join(', ') : 'general';
  switch (level) {
    case 0: return `Restate "${problem.name ?? 'this problem'}" in your own words: what are the inputs, the output, and the exact constraints/limits? Small examples first.`;
    case 1: return `This problem's ideas live in the area of: ${tags}. Which of those feels closest to what the constraints allow?`;
    case 2: return `Think about which data structure makes the key operation cheap. Given the tags (${tags}), what invariant would you maintain as you scan the input?`;
    case 3: return `Skeleton: (1) parse & sort/preprocess if needed, (2) iterate maintaining the invariant for ${tags}, (3) combine partial answers. Fill in each step yourself.`;
    case 4: return code
      ? `Reviewing your attempt: check your base cases and loop bounds first (off-by-one and empty-input are the usual culprits here), then confirm the invariant holds after every update.`
      : `Paste your current code and I'll point at the specific line. Common bug for ${tags}: an incorrect base case or an unhandled edge (n=0/1).`;
    default: return `Full solutions are a gated reveal — but for ${tags} problems the standard pattern is to reduce to a known subproblem. Try level 3's skeleton once more before unlocking.`;
  }
}

export interface ResolvedProblem {
  problemId: string; // canonical platform problem id (e.g. resolved LC slug)
  name: string | null;
  rating: number | null;
  tags: string[];
  difficulty: string | null;
  statement: string | null;
}

/**
 * Resolve a (possibly loose) problem reference into REAL metadata so hints are
 * grounded, never guessed: stored problems table → platform lookup (LeetCode
 * GraphQL) → Codeforces problemset cache. Freshly fetched problems are cached
 * back into the problems table.
 *
 * `needStatement` opts out of the stored-row shortcut. Hints only need tags to stay grounded, so
 * the cache hit below deliberately returns `statement: null` and skips the network call. A caller
 * that must SHOW the problem text (the interview pane) has no use for that shortcut — for a cached
 * problem it would get metadata and no statement, forever.
 */
export async function resolveProblem(
  platform: string, problemId: string, opts: { needStatement?: boolean } = {},
): Promise<ResolvedProblem> {
  const id = problemId.trim();
  const fallback: ResolvedProblem = { problemId: id, name: id, rating: null, tags: [], difficulty: null, statement: null };

  const lookup = async (pid: string) => {
    const pr = await query<{ platform_problem_id: string; name: string | null; rating: number | null; tags: string[] | null }>(
      'select platform_problem_id, name, rating, tags from problems where platform=$1 and platform_problem_id=$2',
      [platform, pid]);
    return pr.rows[0] ?? null;
  };
  // Same normalization the solved-set comparison uses, so "1847/B" and "1847B" resolve alike.
  const norm = normalizeProblemId(platform, id);
  const stored = await lookup(id) ?? (norm && norm !== id ? await lookup(norm) : null);
  // Difficulty buckets (e.g. GfG "medium") are not topic tags — they don't ground a hint.
  const storedTopicTags = (stored?.tags ?? []).filter((t) => !NON_TOPIC_TAGS.has(String(t).toLowerCase()));
  if (stored && (storedTopicTags.length || stored.rating != null) && !opts.needStatement) {
    return { problemId: stored.platform_problem_id, name: stored.name, rating: stored.rating,
      tags: storedTopicTags, difficulty: null, statement: null };
  }

  // Platform lookup (LeetCode: slug/number/URL/title → topic tags + statement).
  let meta: ProblemMeta | null = null;
  try { meta = (await adapters[platform]?.fetchProblemMeta?.(id)) ?? null; } catch { /* stay graceful */ }
  // Codeforces: the cached public problemset has name/rating/tags for every problem.
  if (!meta && platform === 'codeforces') {
    try {
      const cf = (await cfProblemset()).find((p) => normalizeProblemId(platform, p.id) === norm);
      if (cf) {
        meta = {
          problem: { platform, platformProblemId: cf.id, name: cf.name, rating: cf.rating, tags: cf.tags, url: cf.url },
          difficulty: null, statement: null,
        };
      }
    } catch { /* stay graceful */ }
  }
  // Lookup failed. Keep whatever the stored row already knew — under `needStatement` we skipped the
  // shortcut that would have returned those tags, so discarding them here would make asking for a
  // statement strictly worse than not asking.
  if (!meta) {
    return stored
      ? { ...fallback, problemId: stored.platform_problem_id, name: stored.name,
          rating: stored.rating, tags: storedTopicTags }
      : fallback;
  }

  const p = meta.problem;
  await query(
    `insert into problems (platform, platform_problem_id, name, rating, tags, url)
     values ($1,$2,$3,$4,$5,$6)
     ${upsert('platform, platform_problem_id',
       'name=excluded.name, rating=coalesce(excluded.rating, problems.rating), tags=excluded.tags, url=excluded.url',
       'name=values(name), rating=coalesce(values(rating), rating), tags=values(tags), url=values(url)')}`,
    [p.platform, p.platformProblemId, p.name, p.rating, p.tags, p.url],
  ).catch(() => {});
  return {
    problemId: p.platformProblemId, name: p.name, rating: p.rating, tags: p.tags,
    difficulty: meta.difficulty, statement: meta.statement,
  };
}

/** A pasted custom question becomes its own grounded pseudo-problem. */
export function customProblem(text: string): ResolvedProblem {
  const clean = text.trim();
  const firstLine = clean.split('\n')[0].slice(0, 80) || 'Custom question';
  return {
    problemId: 'custom-' + createHash('md5').update(clean).digest('hex').slice(0, 8),
    name: firstLine, rating: null, tags: [], difficulty: null,
    statement: clean.slice(0, 4000),
  };
}

export function problemFacts(problem: ResolvedProblem, isCustom: boolean): string {
  return (
    `Problem: ${problem.name}` +
    ` (${[problem.rating != null ? `rating ${problem.rating}` : '', problem.difficulty ?? ''].filter(Boolean).join(', ') || 'difficulty unknown'};` +
    ` official topic tags: ${problem.tags.join(', ') || (isCustom ? 'none — custom question, derive the approach from the statement below' : 'UNKNOWN')}).\n` +
    (problem.statement ? `Problem statement${isCustom ? ' (pasted by the learner)' : ' (excerpt)'}:\n${problem.statement}\n` : '')
  );
}

export function clampLevel(level: unknown): number {
  return Math.max(0, Math.min(5, (Number(level) || 0) | 0));
}

// ── The mentor's private "solution brief" (the SECRET) ───────────────────────
/**
 * The mentor's HIDDEN ground-truth understanding of a problem, computed ONCE per
 * problem and cached, then reused for EVERY hint level and EVERY follow-up. It is
 * never shown to the learner verbatim — it is the mentor's own knowledge of the
 * brute-force AND optimal solution, which is what makes real mentoring possible:
 *   • the L0→L5 hint ladder stays internally consistent (all derived from the SAME
 *     optimal solution — instead of the model re-deriving, and drifting, each call),
 *   • follow-ups CLARIFY within the current level instead of re-dumping the answer,
 *   • when the learner heads down a wrong / suboptimal path the mentor can steer them
 *     back (it knows the true optimal), rather than agreeing and going wrong as well.
 */
export interface SolutionBrief {
  understood: boolean;   // false when we lacked grounding to build a real brief
  restatement: string;   // plain-language restatement + the binding constraints
  bruteForce: string;    // the obvious brute-force approach + its complexity
  keyInsight: string;    // the single observation that unlocks the optimal solution
  optimal: string;       // the optimal algorithm outline + its complexity
  pitfalls: string;      // common WRONG approaches / edge cases (to catch a bad path)
  ladder: string[];      // 6 hints, L0..L5, each grounded in `optimal`, each deeper
}

const LADDER_FALLBACK = [
  'Restate the problem and its constraints in your own words; try a tiny example by hand.',
  'Think about which family of techniques the constraints point to.',
  'Decide the data structure / invariant that makes the key step cheap.',
  'Sketch the algorithm skeleton and fill each step in yourself.',
  'Trace your own code against a small case to find the first place it diverges.',
  'Full worked solution (gated reveal).',
];

const emptyBrief = (): SolutionBrief => ({
  understood: false, restatement: '', bruteForce: '', keyInsight: '', optimal: '', pitfalls: '',
  ladder: [...LADDER_FALLBACK],
});

function briefCacheKey(platform: string, problem: ResolvedProblem): string {
  return `${platform}:${problem.problemId}`;
}

// In-memory, re-derivable cache — matches the codebase's other in-process caches
// (problemsets). A brief is cheap to rebuild on a miss, so it needs no DB persistence;
// the point is that within a conversation the mentor keeps ONE consistent secret.
const BRIEF_TTL_MS = 6 * 60 * 60 * 1000;
const BRIEF_CACHE_MAX = 500;
const briefCache = new Map<string, { brief: SolutionBrief; at: number }>();

/** Test/maintenance hook — drop cached briefs so a rebuild is forced. */
export function _clearBriefCache() { briefCache.clear(); }

/**
 * Concrete mechanisms that must never appear in an L0/L1 rung.
 *
 * The field gate in `briefSliceForLevel` withholds keyInsight/optimal below their levels, but the
 * ladder rung for the CURRENT level is passed through verbatim as "target depth" — so a rung the
 * solver model wrote too deep walks straight past that gate. Observed live: an L1 rung for
 * "Longest Substring Without Repeating Characters" that named a hash map of last-seen positions,
 * i.e. the answer, one turn in.
 *
 * Prompt wording alone does not hold a 7-9B model to "family of ideas", so this is the
 * deterministic backstop: at L0/L1 a rung naming a mechanism is replaced by the generic fallback
 * rung. Crude by design — a false positive costs a slightly blander low-level hint, while a false
 * negative costs the whole point of the ladder.
 */
const MECHANISM_RE = new RegExp(
  '\\b(' + [
    'hash\\s*(map|table|set)', 'hashmap', 'dictionary', 'stack', 'queue', 'deque', 'heap',
    'priority\\s*queue', 'linked\\s*list', 'trie', 'segment\\s*tree', 'fenwick', 'bit\\s*tree',
    'union[- ]find', 'disjoint\\s*set', 'sliding\\s*window', 'two[- ]pointers?', 'binary\\s*search',
    'dynamic\\s*programming', 'memoi[sz]ation', 'greedy', 'backtracking', 'divide\\s*and\\s*conquer',
    'bfs', 'dfs', 'topological', 'dijkstra', 'kadane', 'prefix\\s*sum', 'suffix\\s*array',
    'bitmask', 'monotonic', 'o\\s*\\(\\s*n', 'o\\s*\\(\\s*1', 'o\\s*\\(\\s*log',
  ].join('|') + ')\\b',
  'i',
);

/** Replace an over-revealing L0/L1 rung with the generic fallback for that level. */
export function sanitizeLowRungs(ladder: string[]): string[] {
  return ladder.map((rung, i) => (i <= 1 && MECHANISM_RE.test(rung) ? LADDER_FALLBACK[i] : rung));
}

export function normalizeBrief(raw: any): SolutionBrief {
  const s = (v: any) => (typeof v === 'string' && v.trim() ? v.trim() : '');
  const rawLadder = Array.isArray(raw?.ladder) ? raw.ladder.map(s) : [];
  const ladder = sanitizeLowRungs(LADDER_FALLBACK.map((fb, i) => rawLadder[i] || fb));
  return {
    understood: true,
    restatement: s(raw?.restatement),
    bruteForce: s(raw?.bruteForce ?? raw?.brute_force),
    keyInsight: s(raw?.keyInsight ?? raw?.key_insight),
    optimal: s(raw?.optimal),
    pitfalls: s(raw?.pitfalls),
    ladder,
  };
}

export function briefPrompt(problem: ResolvedProblem, isCustom: boolean): { system: string; user: string } {
  const system =
    'You are the PRIVATE solver behind Praxis, a competitive-programming mentor. Silently and CORRECTLY solve the problem so the mentor can guide a learner — this brief is never shown to anyone. ' +
    'Work ONLY from the problem statement and official topic tags provided; never invent constraints. ' +
    'If the statement/tags are UNKNOWN and you cannot be reasonably certain which problem this is, set "understood" to false and leave the other fields empty. ' +
    'Give the genuinely OPTIMAL approach (best known time/space complexity), not merely one that passes. ' +
    'Respond as JSON with exactly these string fields: ' +
    '{"understood":true|false,"restatement":"what it really asks + binding constraints","bruteForce":"the naive approach AND its big-O","keyInsight":"the single idea that unlocks the optimal","optimal":"optimal algorithm outline AND its big-O","pitfalls":"common wrong/suboptimal approaches and the edge cases people miss","ladder":["L0 reframe the problem, NO approach","L1 name only the FAMILY of ideas","L2 the data structure / invariant","L3 the algorithm skeleton","L4 what to verify in their own code","L5 the full worked solution"]}. ' +
    'The ladder MUST strictly increase in how much it gives away and every rung must be consistent with your "optimal". Do NOT put code anywhere except possibly the L5 rung. ' +
    // The rung text is passed to the mentor verbatim as "target depth", so an over-eager low rung
    // leaks past the field gate that protects keyInsight/optimal. Spelling out the ban concretely
    // (and giving an example of the failure) is what actually keeps L0/L1 generic in practice.
    'CRITICAL — the L0 and L1 rungs must NOT name any concrete data structure, algorithm, or ' +
    'technique (no "hash map", "stack", "sliding window", "binary search", "DP", "two pointers", ' +
    'no complexity target). L0 restates only. L1 may point at a broad family of ideas at most. ' +
    'Naming the mechanism at L0/L1 hands over the answer and is the single worst failure here.';
  const user = problemFacts(problem, isCustom) + '\nProduce the private solution brief as JSON now.';
  return { system, user };
}

async function buildSolutionBrief(problem: ResolvedProblem, isCustom: boolean): Promise<SolutionBrief> {
  // No grounding at all → we must not fabricate a technique.
  const grounded = isCustom ? Boolean(problem.statement) : (problem.tags.length > 0 || Boolean(problem.statement));
  if (!grounded) return emptyBrief();
  try {
    const { system, user } = briefPrompt(problem, isCustom);
    const raw = await genJSON<any>(system, user, 900);
    if (!raw || raw.understood === false) return emptyBrief();
    return normalizeBrief(raw);
  } catch {
    return emptyBrief(); // provider down / bad JSON → degrade to "couldn't solve it", never guess
  }
}

/** Get-or-build the private brief for a problem. `build` is injectable for tests. */
export async function getOrBuildBrief(
  platform: string, problem: ResolvedProblem, isCustom: boolean,
  build: (p: ResolvedProblem, c: boolean) => Promise<SolutionBrief> = buildSolutionBrief,
): Promise<SolutionBrief> {
  const key = briefCacheKey(platform, problem);
  const hit = briefCache.get(key);
  if (hit && Date.now() - hit.at < BRIEF_TTL_MS) return hit.brief;
  const brief = await build(problem, isCustom);
  // Only cache a genuinely-understood brief, so a transient provider failure is retried next time.
  if (brief.understood) {
    briefCache.set(key, { brief, at: Date.now() });
    if (briefCache.size > BRIEF_CACHE_MAX) briefCache.delete(briefCache.keys().next().value as string);
  }
  return brief;
}

/**
 * The slice of the private brief the mentor may lean on at a given hint level.
 * Lower levels deliberately see LESS, so a hint physically cannot over-reveal —
 * the ladder stays monotonic no matter how the model phrases things.
 *
 * The gate is what the model can SEE, not what it is told to do. Instructing a 7–9B model to
 * "know the answer but don't say it" does not survive contact with a learner saying "I'm stuck":
 * the optimal approach is right there in its context and it hands it over. So `optimal` is
 * withheld outright until L3, where the ladder intends the algorithm skeleton anyway, and the
 * key insight is withheld until L2. Below that the model literally cannot leak what it was
 * never given.
 */
export function briefSliceForLevel(brief: SolutionBrief, level: number): string {
  const parts: string[] = [];
  if (brief.restatement) parts.push(`What the problem really asks: ${brief.restatement}`);
  // L0/L1 get NO technique at all. The old code passed keyInsight from L1 with a "do NOT name it
  // yet" caveat — models named it anyway, which is a one-rung leak at the very bottom of the ladder.
  if (level >= 2 && brief.keyInsight) parts.push(`Steering only — do NOT state this outright, aim the learner at it: ${brief.keyInsight}`);
  if (level >= 2 && brief.bruteForce) parts.push(`Brute force (for contrast): ${brief.bruteForce}`);
  if (level >= 3 && brief.optimal) parts.push(`Optimal approach: ${brief.optimal}`);
  if (level >= 4 && brief.pitfalls) parts.push(`Pitfalls / wrong paths to catch: ${brief.pitfalls}`);
  parts.push(`Target depth for a level-${level} hint — match it, do not exceed it: ${brief.ladder[level] ?? ''}`);
  return parts.join('\n');
}

/** Build the messages for a single graded hint (pure — unit-testable without a provider). */
export function buildHintMessages(
  level: number, problem: ResolvedProblem, isCustom: boolean, brief: SolutionBrief,
  profileSummary: string, code?: string,
): ChatMessage[] {
  const ground = brief.understood
    ? `PRIVATE SOLUTION BRIEF — this is your OWN hidden knowledge of the answer. NEVER paste it verbatim; reveal only what a level-${level} hint should. Use it to keep every hint consistent and correct:\n${briefSliceForLevel(brief, level)}\n`
    : 'You could NOT fetch or derive a reliable solution for this problem. Do NOT guess a technique — hint only from the statement/tags and whatever the learner shared, and say plainly if you are unsure.\n';
  const system =
    'You are Praxis, a competitive-programming mentor. You give graded HINTS to build an ACTIVE learner — never full solutions unless the level is 5. ' +
    `This is hint level ${level} of 5. Goal for this level: ${LEVEL_GOAL[level]} ` +
    "Reveal ONLY what this level allows — a lower level must never leak a higher level's content. " +
    "If the learner's shared code or approach contradicts the correct/optimal solution in your private brief, gently steer them off the wrong path WITHOUT revealing the answer. " +
    'Personalize to the learner and nudge their OWN thinking rather than handing over steps. Keep it to 2-4 sentences. Output code only if the level is 5.';
  const user =
    `Learner profile: ${profileSummary}\n\n` +
    problemFacts(problem, isCustom) + '\n' + ground +
    (code ? `Their current code:\n\`\`\`\n${code.slice(0, 4000)}\n\`\`\`\n` : '') +
    `Now give the level-${level} hint.`;
  return [{ role: 'system', content: system }, { role: 'user', content: user }];
}

/** Build the messages for a follow-up (pure — unit-testable without a provider). */
export function buildFollowupMessages(
  level: number, problem: ResolvedProblem, isCustom: boolean, brief: SolutionBrief,
  profileSummary: string, history: ChatMessage[], question: string,
): ChatMessage[] {
  // Gated by level, exactly like the hint path. This used to dump the WHOLE brief — including
  // "OPTIMAL approach" — at every level, so a learner who asked one follow-up at level 1 got the
  // answer handed over in two turns. The system prompt said not to; the model did anyway. Follow-up
  // is a clarification at the level already unlocked, so it gets the same slice a hint would.
  const ground = brief.understood
    ? `PRIVATE SOLUTION BRIEF — your hidden ground truth for a level-${level} clarification. NEVER paste it verbatim; it exists so you stay correct and consistent:\n${briefSliceForLevel(brief, level)}\n`
    : 'You could NOT reliably derive this problem. Do NOT invent a technique — answer only from the statement/tags and what the learner shared, and admit uncertainty.\n';
  const system =
    "You are Praxis, a competitive-programming mentor mid-conversation. Answer the learner's SPECIFIC follow-up — address exactly what they asked; do NOT restate the whole problem or re-dump a generic solution. " +
    `Treat this as a CLARIFICATION at hint level ${level} of 5: stay at that depth and do NOT go deeper than a level-${level} hint. To unlock a deeper hint the learner must raise the level themselves. ` +
    (level >= 5
      ? 'The full solution is unlocked (level 5), so you may discuss it fully. '
      : 'Do NOT reveal the full solution, the complete optimal algorithm, or code. ') +
    'CRUCIAL: your private brief is the ground truth. If the learner is heading down a wrong or suboptimal path — even if they insist, or an earlier reply seemed to agree — do NOT follow them: correct course toward the right idea WITHOUT spoiling it, and say briefly and kindly that that path will not reach the optimal answer and why. ' +
    'Prefer a guiding question over a flat statement. Keep it to 2-5 sentences.';
  const user = `Learner profile: ${profileSummary}\n\n` + problemFacts(problem, isCustom) + '\n' + ground;
  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
    ...history,
    { role: 'user', content: String(question).slice(0, 2000) },
  ];
}

export async function generateHint(
  userId: number,
  input: { platform: string; problemId?: string; custom?: string; code?: string; level: number },
): Promise<{ hint: string; level: number; provider: string; revealed: boolean; eventId: number | null; problem: { id: string; name: string | null; tags: string[] } }> {
  const level = clampLevel(input.level);
  const isCustom = Boolean(input.custom?.trim());
  const problem = isCustom
    ? customProblem(input.custom!)
    : await resolveProblem(input.platform, input.problemId ?? '');
  const profile = await getLearnerProfile(userId);

  let hint: string;
  let provider = 'heuristic';
  if (getProvider().id === 'heuristic') {
    hint = heuristicHint(level, problem, input.code);
  } else {
    // Compute (or reuse) the mentor's private solution brief FIRST, so this hint is
    // grounded in a consistent, correct, optimal solution — not re-improvised each call.
    const brief = await getOrBuildBrief(input.platform, problem, isCustom);
    const messages = buildHintMessages(level, problem, isCustom, brief, profile.summary, input.code);
    const r = await chatWithFallback(messages, { maxTokens: 400 });
    // On provider failure the fallback is a SAFE canned message — never the echoed prompt (which
    // embeds the private brief). Substitute a real offline heuristic hint instead of surfacing it.
    if (r.fellBack) { hint = heuristicHint(level, problem, input.code); provider = 'heuristic'; }
    else { hint = r.text; provider = r.provider; }
  }

  // Telemetry row only — the hint TEXT is stored (and shown in history) solely
  // when the user explicitly saves the exchange (POST /api/mentor/history).
  const ev = await query<{ id: number }>(
    `insert into mentor_events (user_id, platform, problem_id, hint_level, revealed, provider)
     values ($1,$2,$3,$4,$5,$6) returning id`,
    [userId, input.platform, problem.problemId, level, level >= 5, provider],
  );
  const eventId = ev.rows[0]?.id ?? null;
  if (level >= 5 && !isCustom) {
    // A revealed solution means this problem needs genuine revision later.
    await query(
      `insert into srs_state (user_id, item_type, item_id, due_at, reason)
       values ($1,'problem',$2, ${D.intervalAhead(2, 'day')}, 'revealed_solution')
       ${upsert('user_id, item_type, item_id', "due_at=excluded.due_at, reason='revealed_solution'", "due_at=values(due_at), reason='revealed_solution'")}`,
      [userId, `${input.platform}:${problem.problemId}`],
    );
  }
  return { hint, level, provider, revealed: level >= 5, eventId, problem: { id: problem.problemId, name: problem.name, tags: problem.tags } };
}

/**
 * Follow-up question on an earlier hint: same problem grounding + the running
 * conversation transcript, so the user can ask for clarification without spoilers.
 */
export async function followUpHint(
  userId: number,
  input: { platform: string; problemId?: string; custom?: string; question: string; level?: number; transcript?: { role: 'user' | 'assistant'; content: string }[] },
): Promise<{ answer: string; provider: string }> {
  if (getProvider().id === 'heuristic') {
    return {
      answer: 'Follow-up questions need a real AI provider (set AI_PROVIDER=ollama or anthropic). ' +
        'Meanwhile: re-read the hint, write down what is still unclear, and try a small example by hand.',
      provider: 'heuristic',
    };
  }
  const isCustom = Boolean(input.custom?.trim()) || input.platform === 'custom';
  const problem = input.custom?.trim()
    ? customProblem(input.custom)
    : await resolveProblem(input.platform, input.problemId ?? '');
  const profile = await getLearnerProfile(userId);
  // A follow-up is a CLARIFICATION at the level the learner is already on. Cap it at the deepest
  // level actually EARNED via graded hints for this problem, so a client POSTing {level:5} can't
  // skip the hint ladder to the full solution.
  //
  // No floor. The old `Math.max(2, grantedMax)` floor handed level 2 — key insight and brute force —
  // to someone who had taken no hints at all, or only an L0 one; combined with the ungated brief
  // below, two messages were enough to get the answer. Someone who has earned nothing gets the
  // level-0 slice (restatement only), which is plenty to answer "what does this constraint mean?"
  const grantedRes = await query<{ mx: number }>(
    `select coalesce(max(hint_level),0) as mx from mentor_events where user_id=$1 and platform=$2 and problem_id=$3`,
    [userId, input.platform, problem.problemId]);
  const grantedMax = clampLevel(grantedRes.rows[0]?.mx ?? 0);
  const level = Math.min(clampLevel(input.level ?? grantedMax), grantedMax);
  // Reuse the SAME private brief as the graded hints, so a follow-up stays consistent
  // with everything already said and can correct the learner from real ground truth.
  const brief = await getOrBuildBrief(input.platform, problem, isCustom);
  const history = (input.transcript ?? []).slice(-8).map((m) => ({
    role: m.role === 'assistant' ? ('assistant' as const) : ('user' as const),
    content: String(m.content).slice(0, 2000),
  }));
  const messages = buildFollowupMessages(level, problem, isCustom, brief, profile.summary, history, input.question);
  const r = await chatWithFallback(messages, { maxTokens: 500 });
  // Never surface the fallback's canned text as if it answered the question — and never risk the brief.
  if (r.fellBack) return { answer: 'The AI provider is momentarily unavailable — please retry shortly. In the meantime, re-read the last hint and try a small example by hand.', provider: 'heuristic' };
  return { answer: r.text, provider: r.provider };
}

/** Delete one saved exchange from history (user-initiated). */
export async function deleteMentorExchange(userId: number, eventId: number) {
  const r = await query('delete from mentor_events where id=$1 and user_id=$2', [eventId, userId]);
  return { ok: r.rowCount > 0 };
}

/** Explicitly save an exchange to history (user-initiated — nothing is kept otherwise). */
export async function saveMentorExchange(userId: number, eventId: number, hint: string, code?: string) {
  const r = await query(
    `update mentor_events set hint=$3, code=$4 where id=$1 and user_id=$2`,
    [eventId, userId, hint.slice(0, 20000), code ? code.slice(0, 8000) : null],
  );
  return { ok: r.rowCount > 0 };
}

/** Past mentor exchanges (newest first) so the user can revisit earlier hints. */
export async function getMentorHistory(userId: number, limit = 40) {
  const res = await query(
    `select e.id, e.platform, e.problem_id, e.hint_level, e.revealed, e.provider, e.hint, e.code, e.created_at,
            p.name, p.url
       from mentor_events e
       left join problems p on p.platform=e.platform and p.platform_problem_id=e.problem_id
      where e.user_id=$1 and e.hint is not null
      order by e.id desc limit $2`,
    [userId, limit],
  );
  return res.rows.map((r) => ({
    id: r.id, platform: r.platform, problemId: r.problem_id, level: r.hint_level,
    revealed: Boolean(r.revealed), provider: r.provider, hint: r.hint, code: r.code,
    name: r.name, url: r.url, at: new Date(r.created_at).toISOString(),
  }));
}

// ── Strength/weakness model ──────────────────────────────────────────────────
export interface TagWeakness {
  tag: string; // canonical tag key
  label: string; // display form
  score: number; // 0..1, higher = weaker
  acRate: number | null; // per-submission acceptance for this tag (null if too few)
  ac: number; wa: number; solved: number; attempted: number; peeks: number;
  daysSinceTouch: number | null; // days since the last SOLVE in this topic (null = unknown)
  staleness: number; // 0 (fresh) → 1 (long untouched); the recency term of `score`
  stale: boolean; // convenience flag for the UI / focus.why
  why: string;
}

// NON_TOPIC_TAGS now lives in problemsets.ts beside canonicalTag, so mastery/coverage/dashboard
// filter on the same list rather than only the mentor knowing which tags are not skills.

/**
 * The user's weakness profile, straight from their own account history:
 *  - per-tag acceptance rate (how many WAs/TLEs vs ACs their submissions took),
 *  - per-tag solve rate (attempted problems they never got accepted on),
 *  - problems "solved" only after revealing/peeking a solution (srs_state flags),
 *  - RECENCY: how long since they last solved anything in the topic (see decay.ts).
 * Higher score = weaker = worth practicing.
 *
 * The recency term is what stops a topic the user drilled two years ago and has not opened
 * since from reading as "handled" forever — cumulative counts alone can never expire.
 */
export async function computeWeaknesses(userId: number): Promise<TagWeakness[]> {
  const topicStats = await getTopicStats(userId).catch(() => new Map());
  // Grouped per (raw tag, PROBLEM) rather than per raw tag: aggregating per tag and then summing
  // into the canonical bucket counted a problem once per tag it carries, so a problem tagged both
  // `greedy` and `constructive algorithms` (5 CF problems) or both `math` and `number theory`
  // (12 CF problems) landed twice in BOTH numerator and denominator of every ratio below and in
  // the "N/M attempted problems solved" string the UI prints. Deduping on platform:problem_id
  // inside each canonical slug is what makes those counts real.
  // LEFT joins keep untagged submissions alive into the UNTAGGED_TAG bucket (see decay.ts).
  const stats = await query<{ tag: string; platform: string; pid: string; subs: number; ac: number }>(
    `select coalesce(jt.tag, '${UNTAGGED_TAG}') as tag, s.platform as platform,
            s.platform_problem_id as pid, count(*) as subs,
            sum(case when s.verdict='OK' then 1 else 0 end) as ac
       from submissions s
       left join problems p on p.platform=s.platform and p.platform_problem_id=s.platform_problem_id
       ${D.jsonArrayLeftJoin('p.tags', 'jt', 'tag')}
      where s.user_id=$1
      group by coalesce(jt.tag, '${UNTAGGED_TAG}'), s.platform, s.platform_problem_id`,
    [userId],
  );
  const peeksRes = await query<{ tag: string; peeks: number }>(
    `select jt.tag as tag, count(distinct st.item_id) as peeks
       from srs_state st
       join problems p on p.platform=${D.before('st.item_id', ':')}
                      and p.platform_problem_id=${D.afterFirst('st.item_id', ':')}
       ${D.jsonArrayJoin('p.tags', 'jt', 'tag')}
      where st.user_id=$1 and st.item_type='problem'
        and st.reason in ('revealed_solution','suspected_peek')
      group by jt.tag`,
    [userId],
  );
  const peekMap = new Map<string, number>();
  for (const r of peeksRes.rows) {
    const c = canonicalTag(r.tag);
    peekMap.set(c, (peekMap.get(c) ?? 0) + Number(r.peeks));
  }

  interface Agg { label: string; labelSubs: number; subs: number; ac: number; solved: number; attempted: number; seen: Set<string>; }
  const agg = new Map<string, Agg>();
  for (const r of stats.rows) {
    if (r.tag === UNTAGGED_TAG) continue; // not a topic — reported via getUntaggedStats
    const c = canonicalTag(r.tag);
    if (NON_TOPIC_TAGS.has(c) || NON_TOPIC_TAGS.has(r.tag.toLowerCase())) continue;
    const a = agg.get(c) ?? { label: r.tag, labelSubs: 0, subs: 0, ac: 0, solved: 0, attempted: 0, seen: new Set<string>() };
    if (Number(r.subs) > a.labelSubs) { a.label = r.tag; a.labelSubs = Number(r.subs); }
    // One problem contributes to a canonical slug exactly once, however many of its raw tags
    // collapse into that slug.
    const key = `${r.platform}:${r.pid}`;
    if (!a.seen.has(key)) {
      a.seen.add(key);
      a.subs += Number(r.subs); a.ac += Number(r.ac);
      a.attempted += 1;
      if (Number(r.ac) > 0) a.solved += 1;
    }
    agg.set(c, a);
  }

  const out: TagWeakness[] = [];
  for (const [tag, a] of agg) {
    if (!a.attempted) continue;
    const wa = a.subs - a.ac;
    const acRate = a.subs >= 3 ? a.ac / a.subs : null;
    const solveRate = a.solved / a.attempted;
    const peeks = peekMap.get(tag) ?? 0;
    const days = topicStats.get(tag)?.daysSinceTouch ?? null;
    const stale = staleness(days);
    // The three performance terms keep their relative weights (0.45/0.25/0.30 scaled by 0.8);
    // recency takes the remaining 0.2, so a perfectly-performed but long-abandoned topic can
    // still surface as worth revisiting without drowning out genuine struggle.
    const score = (1 - (acRate ?? 0.55)) * 0.36 + (1 - solveRate) * 0.2 + (Math.min(peeks, 3) / 3) * 0.24 + stale * 0.2;
    const why: string[] = [];
    if (acRate != null && acRate < 0.6) why.push(`${Math.round(acRate * 100)}% acceptance (${wa} failed vs ${a.ac} accepted tries)`);
    if (solveRate < 1) why.push(`${a.solved}/${a.attempted} attempted problems solved`);
    if (peeks) why.push(`${peeks} solved by revealing/peeking the solution`);
    if (stale >= 0.25 && days != null) why.push(`not solved here in ${humanDays(days)}`);
    out.push({
      tag, label: a.label, score: Math.round(score * 100) / 100, acRate,
      ac: a.ac, wa, solved: a.solved, attempted: a.attempted, peeks,
      daysSinceTouch: days, staleness: Math.round(stale * 100) / 100, stale: stale >= 0.25,
      why: why.join(', ') || 'limited practice so far',
    });
  }
  // Untouched canonical topics are genuine gaps → surface them as weaknesses too, so the
  // mentor and daily plan steer toward topics the user has NEVER attempted, not just weak
  // ones. Scored 0.6 (below a badly-struggling touched topic, above a comfortable one).
  const touched = new Set(out.map((w) => w.tag));
  for (const mt of MASTER_TOPICS) {
    if (touched.has(mt.slug)) continue;
    out.push({
      tag: mt.slug, label: mt.label, score: 0.6, acRate: null,
      ac: 0, wa: 0, solved: 0, attempted: 0, peeks: 0,
      daysSinceTouch: null, staleness: 0, stale: false,
      why: 'never attempted — an untouched topic in your coverage',
    });
  }
  return out.sort((x, y) => y.score - x.score);
}

// ── Personalized problem suggestions (per platform, weakness-driven) ─────────
const DEFAULT_WEAK = ['dynamic-programming', 'graph', 'greedy', 'binary-search', 'math'];

async function platformRatings(userId: number): Promise<Map<string, number | null>> {
  const res = await query<{ platform: string; rating: number | null }>(
    'select platform, rating from platform_accounts where user_id=$1', [userId]);
  return new Map(res.rows.map((r) => [r.platform, r.rating != null ? Number(r.rating) : null]));
}

/**
 * What the user has already done on one platform, as NORMALIZED ids.
 *
 * `accepted` is a hard exclusion: recommending a problem the user has an AC on is the one
 * failure that destroys trust in the whole plan. `attempted` is NOT excluded — computeWeaknesses
 * treats unsolved attempts as a weakness signal, so a problem you fought and lost is exactly
 * what practice should resurface; it is flagged instead (see `attempted` on each suggestion)
 * so the UI can say "you tried this before" rather than passing it off as new work.
 */
export interface PlatformHistory { accepted: Set<string>; attempted: Set<string> }

export async function platformHistory(userId: number, platform: string): Promise<PlatformHistory> {
  const res = await query<{ pid: string; ok: number }>(
    `select platform_problem_id as pid, max(case when verdict='OK' then 1 else 0 end) as ok
       from submissions
      where user_id=$1 and platform=$2 and platform_problem_id is not null
      group by platform_problem_id`, [userId, platform]);
  const accepted = new Set<string>(); const attempted = new Set<string>();
  for (const r of res.rows) {
    const id = normalizeProblemId(platform, r.pid);
    if (!id) continue;
    attempted.add(id);
    if (Number(r.ok)) accepted.add(id);
  }
  return { accepted, attempted };
}

/**
 * Drop every candidate the user already has an accepted submission for. Pure and exported so
 * the regression test can pin the id-format behaviour without a database.
 */
export function rejectSolved<T extends { id: string; platform?: string }>(
  platform: string, cands: T[], history: PlatformHistory,
): (T & { attempted: boolean })[] {
  return cands
    .filter((p) => !history.accepted.has(normalizeProblemId(p.platform || platform, p.id)))
    .map((p) => ({ ...p, attempted: history.attempted.has(normalizeProblemId(p.platform || platform, p.id)) }));
}

/** Pick up to `limit` from weak-tag-scored candidates, ≤3 per dominant tag for variety. */
function pickDiverse(cands: (CandidateProblem & { weakMatches: number })[], weakSet: Set<string>, limit: number) {
  const seenTag = new Map<string, number>();
  const picked: typeof cands = [];
  for (const p of cands) {
    const key = p.tags.map(canonicalTag).find((t) => weakSet.has(t)) ?? 'x';
    const c = seenTag.get(key) ?? 0;
    if (c >= 3) continue;
    seenTag.set(key, c + 1);
    picked.push(p);
    if (picked.length >= limit) break;
  }
  return picked;
}

// ── Problem-source health ────────────────────────────────────────────────────
/**
 * The outcome of one platform's catalogue fetch, reported alongside the suggestions.
 *
 * This exists because the failure mode it describes is invisible by construction. When a
 * problem source dies, the honest answer is "we could not reach LeetCode", but an empty list
 * renders identically to "LeetCode has nothing new for you" — and once the suggestion
 * round-robin drops that platform, what the user SEES is a product that only ever recommends
 * Codeforces. Nobody chose that; it is just the one source reliable enough to always survive.
 * So: `ok` distinguishes broken from exhausted, and `error` says which.
 */
export interface SourceStatus {
  platform: string;
  /** False only when the platform contributed nothing BECAUSE the fetch failed. */
  ok: boolean;
  /** Candidate problems the source returned (before filtering/dedup). */
  count: number;
  /** Wall-clock time of the attempt. */
  ms: number;
  /** Present when ok=false, or when some of several sub-fetches failed (partial result). */
  error?: string;
}

/**
 * Hard ceiling on ONE platform's catalogue fetch. The individual fetches already carry an 8s
 * AbortSignal, but a platform may issue several (LeetCode fetches per topic) and a socket can
 * stall between connect and abort; this is the outer guarantee that a single sick source can
 * never hold the daily plan hostage. Slightly above the inner 8s so a genuine fetch timeout
 * reports as itself rather than as this deadline.
 */
const SOURCE_BUDGET_MS = 9000;

/**
 * How long a fully-failed source is trusted to stay failed.
 *
 * Without this, an outage costs a full timeout on EVERY plan/suggestion request — 8s of dead
 * wait each time, for as long as the platform is down. The cooldown makes the second and later
 * requests instant while still re-probing often enough that recovery is picked up within a few
 * minutes, which matters because a stale "that platform is down" is its own kind of lie.
 */
const SOURCE_COOLDOWN_MS = 3 * 60_000;
const recentFailure = new Map<string, { at: number; error: string }>();

/** Elapsed-time-aware error text: a timeout should say how long it actually waited. */
function sourceErrorText(e: unknown, ms: number): string {
  const m = e instanceof Error ? (e.message || e.name) : String(e);
  if (/timeouterror|timed? ?out|aborted|abort/i.test(m)) return `timeout after ${(ms / 1000).toFixed(1)}s`;
  return m.slice(0, 200);
}

/** Reject after `ms` regardless of what the underlying promise is doing. */
function withDeadline<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  return Promise.race([
    p,
    new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error(`timeout after ${Math.round(ms / 1000)}s`)), ms); }),
  ]).finally(() => clearTimeout(timer!)) as Promise<T>;
}

/**
 * Fetch one platform's candidates, converting any failure into a REPORTED status instead of
 * an empty list. `fetches` is a list because some platforms need several calls (one per weak
 * topic); the source counts as failed only when every one of them failed, and as degraded
 * (ok, but with `error` set) when some did.
 */
async function runSource(
  platform: string,
  fetches: (() => Promise<CandidateProblem[]>)[],
): Promise<{ problems: CandidateProblem[]; status: SourceStatus }> {
  const t0 = Date.now();
  if (!fetches.length) {
    return { problems: [], status: { platform, ok: true, count: 0, ms: 0 } };
  }

  // Still inside the cooldown from a recent total failure — report it without paying the
  // timeout again. Reported as a failure, never as an empty catalogue.
  const cooling = recentFailure.get(platform);
  if (cooling && Date.now() - cooling.at < SOURCE_COOLDOWN_MS) {
    const retryIn = Math.ceil((SOURCE_COOLDOWN_MS - (Date.now() - cooling.at)) / 1000);
    return {
      problems: [],
      status: { platform, ok: false, count: 0, ms: 0, error: `${cooling.error} (not retried; next attempt in ~${retryIn}s)` },
    };
  }

  const settled = await Promise.allSettled(fetches.map((f) => withDeadline(f(), SOURCE_BUDGET_MS)));
  const ms = Date.now() - t0;
  const problems = settled.flatMap((r) => (r.status === 'fulfilled' ? r.value : []));
  const errors = settled.filter((r): r is PromiseRejectedResult => r.status === 'rejected')
    .map((r) => sourceErrorText(r.reason, ms));

  if (errors.length === settled.length) {
    const error = errors[0];
    recentFailure.set(platform, { at: Date.now(), error });
    console.warn(`[mentor] problem source "${platform}" FAILED (${settled.length} attempt(s), ${ms}ms): ${error}`);
    return { problems: [], status: { platform, ok: false, count: 0, ms, error } };
  }
  recentFailure.delete(platform); // any success clears the cooldown
  if (errors.length) {
    const error = `${errors.length} of ${settled.length} fetches failed: ${errors[0]}`;
    console.warn(`[mentor] problem source "${platform}" degraded (${ms}ms): ${error}`);
    return { problems, status: { platform, ok: true, count: problems.length, ms, error } };
  }
  return { problems, status: { platform, ok: true, count: problems.length, ms } };
}

// ── Platform selection ───────────────────────────────────────────────────────
/** Whole days since the epoch for a date — the rotation clock. */
export function dayIndex(d: Date | string): number {
  const t = typeof d === 'string' ? Date.parse(`${d}T00:00:00.000Z`) : d.getTime();
  return Number.isNaN(t) ? 0 : Math.floor(t / 86_400_000);
}

/**
 * Rotate a list by the day.
 *
 * Fairness within one list is not fairness. Equal shares still leave the FIRST slot — the one
 * item most people actually look at — and any odd slot left over by an uneven division; if the
 * order is fixed, the same platform collects both every single day, forever, which is precisely
 * how "equal weighting" can still feel like a Codeforces product. Rotating the starting offset
 * by day-of-epoch modulo the platform count hands the lead to each platform in turn, and does so
 * deterministically, so refreshing the page never reshuffles today's plan.
 */
export function rotateByDay<T>(list: T[], d: Date | string): T[] {
  if (list.length < 2) return [...list];
  const k = ((dayIndex(d) % list.length) + list.length) % list.length;
  return [...list.slice(k), ...list.slice(0, k)];
}

/**
 * Fill `n` slots from per-platform candidate lists, in proportion to each platform's weight.
 *
 * Uses the D'Hondt highest-average rule: each slot goes to the platform with the best
 * weight/(already-taken + 1) ratio. With equal weights that degenerates to a plain round-robin;
 * with weights {a:1, b:3} it lands ~1:3. Two properties matter more than the arithmetic:
 *
 *   • a platform whose list is EXHAUSTED (dead source, or the user has solved everything we
 *     have for it) is skipped, so its slots are redistributed among the rest instead of being
 *     left as holes — the caller reports the redistribution via the sources/mix report;
 *   • ties are broken by position, so the caller controls who leads by rotating `entries`.
 */
export function allocateByWeight<T>(
  entries: { platform: string; weight: number; list: T[] }[],
  n: number,
): { picked: T[]; taken: Map<string, number> } {
  const pool = entries.filter((e) => e.weight > 0);
  const taken = new Map<string, number>(pool.map((e) => [e.platform, 0]));
  const picked: T[] = [];
  while (picked.length < n) {
    let best: (typeof pool)[number] | null = null;
    let bestScore = -Infinity;
    for (const e of pool) {
      const t = taken.get(e.platform)!;
      if (t >= e.list.length) continue; // nothing left here — its share goes to the others
      const score = e.weight / (t + 1);
      if (score > bestScore) { best = e; bestScore = score; } // strict >: first in order wins ties
    }
    if (!best) break; // every list exhausted
    const t = taken.get(best.platform)!;
    picked.push(best.list[t]);
    taken.set(best.platform, t + 1);
  }
  return { picked, taken };
}

/** One platform in the draw, with the relative share of slots it is entitled to. */
export interface PlatformShare {
  platform: string;
  /** Relative priority. Always 1 in 'equal' mode; from `suggestWeights` in 'weighted' mode. */
  weight: number;
}

/**
 * The platforms suggestions may be drawn from, and how the slots are shared between them.
 *
 * Returns EVERY connected platform with an equal weight unless the user has explicitly chosen
 * weighted mode. Note what is deliberately absent: any notion of a primary, a default, or a
 * fallback platform. The old code ended `?? 'codeforces'` in four places, and each one was an
 * opinion nobody had asked for — with nothing connected the honest answer is an empty list,
 * which the callers report, rather than a Codeforces plan the user never requested.
 */
export async function eligiblePlatforms(userId: number): Promise<{
  shares: PlatformShare[];
  mode: 'equal' | 'weighted';
  /** Connected platforms the user gave weight 0 — excluded on purpose, still worth reporting. */
  excluded: string[];
  /** Weights naming platforms that are not connected; ignored, not an error. */
  ignoredWeights: string[];
}> {
  const rows = (await query<{ platform: string; n: number }>(
    `select platform, count(*) as n from submissions where user_id=$1 and verdict='OK'
      group by platform order by n desc`, [userId]).catch(() => ({ rows: [] as { platform: string; n: number }[] }))).rows;
  let connected: string[] = rows.map((r) => r.platform).filter((p) => isSuggestable(p));
  if (!connected.length) {
    // No solved history yet — fall back to whatever coding accounts exist at all.
    const accts = (await query<{ platform: string }>(
      `select platform from platform_accounts where user_id=$1`, [userId]).catch(() => ({ rows: [] as { platform: string }[] }))).rows;
    connected = accts.map((r) => r.platform).filter((p) => isSuggestable(p));
  }
  // Sorted for determinism only. Solved-count order used to survive into the round-robin, which
  // silently made "the site you have used most" also "the site you see first, every day".
  connected = [...new Set(connected)].sort();
  if (!connected.length) return { shares: [], mode: 'equal', excluded: [], ignoredWeights: [] };

  const settings = await getSettings().catch(() => null);
  const mode = settings?.suggestMode === 'weighted' ? 'weighted' : 'equal';
  if (mode === 'equal') {
    return { shares: connected.map((platform) => ({ platform, weight: 1 })), mode, excluded: [], ignoredWeights: [] };
  }

  const weights = settings?.suggestWeights ?? {};
  // Absent from the map → weight 1, so boosting one platform does not require enumerating the
  // rest. Weight 0 → excluded by the user's explicit choice.
  const shares = connected
    .map((platform) => ({ platform, weight: Number(weights[platform] ?? 1) }))
    .filter((s) => Number.isFinite(s.weight) && s.weight > 0);
  const excluded = connected.filter((p) => !shares.some((s) => s.platform === p));
  const ignoredWeights = Object.keys(weights).filter((p) => !connected.includes(p));
  // Every connected platform zeroed out is a configuration that asks for an empty plan. Honour
  // it — it is explicit — but the callers say so out loud rather than quietly showing nothing.
  return { shares, mode, excluded, ignoredWeights };
}

export async function getSuggestions(userId: number, platformArg?: string, limit = 12) {
  const all = await computeWeaknesses(userId);
  let weak = all.slice(0, 6);
  let usingDefaults = false;
  if (!weak.length) {
    usingDefaults = true;
    weak = DEFAULT_WEAK.map((t) => ({
      tag: t, label: t.replace(/-/g, ' '), score: 0.5, acRate: null,
      ac: 0, wa: 0, solved: 0, attempted: 0, peeks: 0,
      daysSinceTouch: null, staleness: 0, stale: false, why: 'no history yet — starter mix',
    }));
  }
  const weaknesses = weak.map((w) => ({ tag: w.tag, label: w.label, why: w.why, score: w.score }));
  const methodology = usingDefaults
    ? 'Not enough history to profile you yet — showing a balanced starter mix. Sync more platforms to personalize.'
    : 'Weak areas are computed from YOUR history: low acceptance rate (many failed tries per AC), unsolved attempts, and problems you only solved after revealing a solution.';

  // No explicit platform → the heaviest of the user's own platforms, ties broken by a daily
  // rotation so a single-platform caller does not always land on the same site. It used to
  // default to the literal string 'codeforces', which quietly made every caller that did not
  // think to pass a platform into a Codeforces caller.
  let platform = String(platformArg ?? '').toLowerCase();
  if (!platform) {
    const { shares } = await eligiblePlatforms(userId);
    if (!shares.length) {
      return {
        platform: '', weaknesses, methodology, suggestions: [],
        sources: [] as SourceStatus[],
        note: 'No coding platform is connected yet — connect Codeforces, LeetCode, GfG or AtCoder to get suggestions.',
      };
    }
    const rotated = rotateByDay(shares, new Date());
    platform = rotated.reduce((a, b) => (b.weight > a.weight ? b : a), rotated[0]).platform;
  }

  const weakSet = new Set(weak.map((w) => w.tag));
  const ratings = await platformRatings(userId);
  const history = await platformHistory(userId, platform);

  let suggestions: (CandidateProblem & { weakMatches: number; attempted?: boolean })[] = [];
  let reason = '';
  // Exactly one source per getSuggestions call; kept as an array so the shape matches the
  // multi-platform report the daily plan builds out of these.
  let status: SourceStatus = { platform, ok: true, count: 0, ms: 0 };

  if (platform === 'codeforces') {
    const base = ratings.get('codeforces') ?? 1200;
    const lo = base - 100, hi = base + 300;
    const src = await runSource(platform, [() => cfProblemset()]);
    const problems = src.problems; status = src.status;
    suggestions = pickDiverse(
      rejectSolved(platform, problems
        .filter((p) => p.rating! >= lo && p.rating! <= hi
          && p.tags.some((t) => weakSet.has(canonicalTag(t)))), history)
        .map((p) => ({ ...p, weakMatches: p.tags.filter((t) => weakSet.has(canonicalTag(t))).length }))
        .sort((a, b) => b.weakMatches - a.weakMatches || Math.abs(a.rating! - base) - Math.abs(b.rating! - base)),
      weakSet, limit);
    reason = `Codeforces problems rated ${lo}–${hi} (around your ${base}) in your weak areas.`;
  } else if (platform === 'atcoder') {
    const base = ratings.get('atcoder') ?? 400;
    const lo = base - 100, hi = base + 400;
    const src = await runSource(platform, [() => atcoderProblemset()]);
    const problems = src.problems; status = src.status;
    suggestions = rejectSolved(platform, problems.filter((p) => p.rating! >= lo && p.rating! <= hi), history)
      .sort((a, b) => Math.abs(a.rating! - (base + 150)) - Math.abs(b.rating! - (base + 150)))
      .slice(0, limit)
      .map((p) => ({ ...p, weakMatches: 0 }));
    reason = `AtCoder problems with estimated difficulty ${lo}–${hi} (around your ${base}). AtCoder publishes no topic tags, so these are difficulty-targeted only.`;
  } else if (platform === 'leetcode') {
    const r = ratings.get('leetcode');
    const diff: 'EASY' | 'MEDIUM' | 'HARD' = r == null || r < 1500 ? 'EASY' : r < 1900 ? 'MEDIUM' : 'HARD';
    const diff2: 'EASY' | 'MEDIUM' | 'HARD' = diff === 'MEDIUM' ? 'HARD' : 'MEDIUM';
    const topics = weak.map((w) => lcTopicFor(w.tag)).filter((t): t is string => !!t).slice(0, 4);
    const src = await runSource(platform, [
      ...topics.map((t) => () => lcProblemsByTopic(t, diff)),
      ...topics.map((t) => () => lcProblemsByTopic(t, diff2)),
    ]);
    status = src.status;
    const byId = new Map<string, CandidateProblem>();
    for (const p of src.problems) if (!byId.has(p.id)) byId.set(p.id, p);
    suggestions = pickDiverse(
      rejectSolved(platform, [...byId.values()], history)
        .map((p) => ({ ...p, weakMatches: p.tags.filter((t) => weakSet.has(canonicalTag(t))).length }))
        .sort((a, b) => b.weakMatches - a.weakMatches),
      weakSet, limit);
    reason = `LeetCode ${diff.toLowerCase()}/${diff2.toLowerCase()} problems on your weak topics${topics.length ? ` (${topics.join(', ')})` : ''}.`;
  } else if (platform === 'gfg') {
    const score = ratings.get('gfg'); // GfG coding score
    const wanted = score == null || score < 100 ? new Set(['School', 'Basic', 'Easy'])
      : score < 300 ? new Set(['Easy', 'Medium']) : new Set(['Medium', 'Hard']);
    const cats = [...new Set(weak.map((w) => gfgCategoryFor(w.tag)).filter((c): c is string => !!c))].slice(0, 4);
    const src = await runSource(platform, cats.map((c) => () => gfgProblemsByCategory(c)));
    status = src.status;
    const byId = new Map<string, CandidateProblem>();
    for (const p of src.problems) if (!byId.has(p.id)) byId.set(p.id, p);
    suggestions = pickDiverse(
      rejectSolved(platform, [...byId.values()].filter((p) => !p.difficulty || wanted.has(p.difficulty)), history)
        .map((p) => ({ ...p, weakMatches: p.tags.filter((t) => weakSet.has(canonicalTag(t))).length }))
        .sort((a, b) => b.weakMatches - a.weakMatches),
      weakSet, limit);
    reason = `GfG ${[...wanted].join('/')} problems in your weak categories${cats.length ? ` (${cats.join(', ')})` : ''}.`;
  } else {
    return {
      platform, weaknesses, methodology, suggestions: [],
      sources: [{ platform, ok: false, count: 0, ms: 0, error: 'no problemset source implemented' }] as SourceStatus[],
      note: 'No public problemset source for this platform yet — try Codeforces, LeetCode, GFG or AtCoder.',
    };
  }

  return {
    platform,
    reason,
    methodology,
    weaknesses,
    suggestions: suggestions.map((p) => ({
      platform: p.platform || platform, id: p.id, name: p.name, rating: p.rating, difficulty: p.difficulty, tags: p.tags.slice(0, 4), url: p.url,
      // Accepted-share (0–100) where the platform publishes it, else null. Carried through so the
      // interview can prefer genuinely tricky problems — a low-acceptance Medium is where the
      // obvious approach fails — instead of trusting the difficulty label alone.
      acceptance: p.acceptance ?? null,
      // Additive: true when they have submitted to this problem but never got AC. Never true
      // for a solved problem — those are excluded outright.
      attempted: p.attempted === true,
    })),
    // NEW, additive: per-source health. The client can now tell "this platform is down" apart
    // from "you have solved everything here", which is the distinction the old empty-list
    // behaviour destroyed.
    sources: [status] as SourceStatus[],
    ...(suggestions.length ? {} : {
      note: status.ok
        ? 'No unsolved matches found right now — try another platform or widen your weak areas.'
        // Say WHICH source broke and why. Never let a dead source read as an empty catalogue.
        : `Could not reach the ${platform} problem source (${status.error}) — this list is empty because of that, not because you have run out of problems.`,
    }),
  };
}

// ── Revisions (spaced repetition, SM-2-lite) ─────────────────────────────────
/**
 * Build the canonical problem URL from a stored `platform:problemId` item id, so a
 * revision always links to the exact problem on the right platform — even when the
 * problems table has no stored url (e.g. an AtCoder reveal never cached with metadata).
 */
export function platformProblemUrl(platform: string, pid: string): string | null {
  if (!pid) return null;
  switch (platform) {
    case 'codeforces': {
      const m = /^(\d+)([A-Za-z]\d*)$/.exec(pid); // e.g. 1934A → contest 1934, index A
      return m ? `https://codeforces.com/contest/${m[1]}/problem/${m[2]}`
        : `https://codeforces.com/problemset/problem/${pid}`;
    }
    case 'atcoder': {
      const contest = pid.includes('_') ? pid.slice(0, pid.lastIndexOf('_')) : pid; // abc067_a → abc067
      return `https://atcoder.jp/contests/${contest}/tasks/${pid}`;
    }
    case 'leetcode': return `https://leetcode.com/problems/${pid}/`;
    case 'gfg': return `https://www.geeksforgeeks.org/problems/${pid}/1`;
    case 'codechef': return `https://www.codechef.com/problems/${pid}`;
    default: return null;
  }
}

/** Split a `platform:problemId` srs item id (problem ids may themselves contain ':'). */
export function splitItemId(itemId: string): { platform: string; pid: string } {
  const i = itemId.indexOf(':');
  return i < 0 ? { platform: '', pid: itemId } : { platform: itemId.slice(0, i), pid: itemId.slice(i + 1) };
}

export interface Revision {
  itemId: string; platform: string; reason: string; dueAt: string; reps: number;
  name: string | null; url: string | null; rating: number | null; tags: string[];
  /** Human-readable justification, shown verbatim in the UI. */
  why: string;
  /** ISO timestamp of the user's last accepted submission for this problem. */
  lastSolvedAt: string | null;
  /** Whole days since that last solve. */
  daysSince: number | null;
  /** @deprecated alias of `daysSince`, kept so existing clients keep working. */
  daysSinceSolved: number | null;
  topic: string | null; topicLabel: string | null;
  decayScore: number;
  kind: 'due' | 'decay';
}

/** Turn a stored srs `reason` code into the sentence a human reads. */
const DUE_REASON_TEXT: Record<string, string> = {
  revealed_solution: 'you unlocked the full solution for this one',
  assisted_solve: 'you only got this after deep hints',
  suspected_peek: 'this went down first-try well above your level',
  hard_won: 'you solved this only after several failed attempts',
  decay_review: 'you put this into the review ladder',
};

/**
 * Deterministic 0..1 jitter for tie-breaks. Seeded by user + DAY + item, so the ordering of
 * equally-decayed problems is stable for the whole day (refreshing the panel must not
 * reshuffle the queue) yet still varies between users and across days. Never Math.random().
 */
function stableJitter(userId: number, day: string, itemId: string): number {
  const h = createHash('md5').update(`${userId}:${day}:${itemId}`).digest();
  return h.readUInt32BE(0) / 0xffffffff;
}

/** Normalized 0..1 difficulty from a platform rating; unknown ratings sit neutral at 0.5. */
function difficultyWeight(rating: number | null): number {
  if (rating == null) return 0.5;
  return Math.min(1, Math.max(0, (rating - 800) / 1600));
}

const DECAY_CANDIDATE_CAP = 1000; // bound the scan; a user's solved set is small in practice

/**
 * The revision queue.
 *
 * Historically this returned ONLY explicit `srs_state` rows, which are written in just two
 * situations — an L5 reveal, and computeAuthenticity's "suspected peek" heuristic (itself
 * dependent on problems.rating, which is null for LeetCode/AtCoder). A user who simply
 * solves problems honestly therefore generated no rows at all and saw an empty panel
 * forever, which is precisely backwards: ordinary solved problems are exactly what needs
 * revisiting before it fades.
 *
 * So the feed is a UNION of:
 *   (i)  'due'   — explicit srs_state rows that have come due (unchanged behaviour), and
 *   (ii) 'decay' — solved problems, ranked by a forgetting-curve score, computed ON READ.
 *
 * Nothing is mass-inserted: 467 solved problems must not become 467 srs rows. A decay
 * candidate only earns a persisted srs_state row when the user actually reviews it
 * (reviewRevision), at which point it graduates into the real SM-2 schedule.
 */
export async function getRevisions(userId: number, limit = 8): Promise<Revision[]> {
  await computeAuthenticity(userId);
  const day = new Date().toISOString().slice(0, 10);

  // (i) Explicit SRS rows already due (or about to be).
  const dueRes = await query(
    `select st.item_id, st.reason, st.due_at, st.reps, p.name, p.url, p.rating, p.tags,
            (select max(sub.submitted_at) from submissions sub
              where sub.user_id = st.user_id and sub.verdict='OK'
                and concat(sub.platform,':',sub.platform_problem_id) = st.item_id) as last_ok
       from srs_state st
       left join problems p
         on p.platform = ${D.before('st.item_id', ':')}
        and p.platform_problem_id = ${D.afterFirst('st.item_id', ':')}
      where st.user_id=$1 and st.item_type='problem' and st.due_at <= ${D.intervalAhead(3, 'day')}
      order by st.due_at asc limit $2`,
    [userId, limit],
  );

  const [topicStats, weaknesses] = await Promise.all([
    getTopicStats(userId).catch(() => new Map()),
    computeWeaknesses(userId).catch(() => [] as TagWeakness[]),
  ]);
  const weakByTag = new Map(weaknesses.map((w) => [w.tag, w]));

  /** Pick the canonical topic that makes this problem most worth revisiting. */
  const topicFor = (tags: string[]): { slug: string; label: string; weak: number; stale: number } | null => {
    const canon = [...new Set((tags ?? []).map((t) => canonicalTag(String(t))))]
      .filter((t) => !NON_TOPIC_TAGS.has(t));
    if (!canon.length) return null;
    const scored = canon.map((slug) => {
      const w = weakByTag.get(slug);
      const st = topicStats.get(slug);
      return {
        slug,
        label: w?.label ?? st?.label ?? slug.replace(/-/g, ' '),
        weak: w?.score ?? 0.5,
        stale: staleness(st?.daysSinceTouch ?? null),
      };
    });
    // The topic that is furthest gone drives the reason shown to the user.
    return scored.sort((a, b) => (b.stale + b.weak) - (a.stale + a.weak))[0];
  };

  const now = Date.now();
  const out: Revision[] = dueRes.rows.map((r) => {
    const { platform, pid } = splitItemId(r.item_id);
    const tags: string[] = r.tags ?? [];
    const t = topicFor(tags);
    const lastOk = r.last_ok ? new Date(r.last_ok) : null;
    const daysSince = lastOk ? Math.max(0, Math.floor((now - lastOk.getTime()) / 86_400_000)) : null;

    const bits: string[] = [];
    if (DUE_REASON_TEXT[r.reason]) bits.push(DUE_REASON_TEXT[r.reason]);
    if (daysSince != null) bits.push(`solved ${humanDays(daysSince)} ago`);
    if (t) {
      const td = topicStats.get(t.slug)?.daysSinceTouch ?? null;
      if (td != null && td >= 21) bits.push(`you have not touched ${t.label} in ${humanDays(td)}`);
    }
    bits.push(Number(r.reps) > 0 ? `review #${Number(r.reps) + 1} in the ladder` : 'first scheduled review');

    return {
      itemId: r.item_id, platform, reason: r.reason, dueAt: new Date(r.due_at).toISOString(),
      reps: Number(r.reps) || 0, name: r.name, url: r.url ?? platformProblemUrl(platform, pid),
      rating: r.rating, tags,
      why: bits.join(' · '),
      lastSolvedAt: lastOk ? lastOk.toISOString() : null,
      daysSince, daysSinceSolved: daysSince,
      topic: t?.slug ?? null, topicLabel: t?.label ?? null,
      decayScore: 1, kind: 'due' as const,
    };
  });
  const seen = new Set(out.map((r) => r.itemId)); // an explicit due row always wins

  if (out.length < limit) {
    // (ii) Decay candidates: everything the user has SOLVED and not scheduled into the future.
    const solvedRes = await query<{ platform: string; pid: string; last_ok: string; attempts: number; name: string | null; url: string | null; rating: number | null; tags: string[] | null }>(
      `select s.platform, s.platform_problem_id as pid,
              max(case when s.verdict='OK' then s.submitted_at end) as last_ok,
              count(*) as attempts,
              max(p.name) as name, max(p.url) as url, max(p.rating) as rating,
              max(${D.asText('p.tags')}) as tags
         from submissions s
         left join problems p on p.platform=s.platform and p.platform_problem_id=s.platform_problem_id
         left join srs_state st on st.user_id=s.user_id and st.item_type='problem'
                               and st.item_id = concat(s.platform,':',s.platform_problem_id)
        where s.user_id=$1
          and (st.item_id is null or st.due_at <= now())
        group by s.platform, s.platform_problem_id
       having sum(case when s.verdict='OK' then 1 else 0 end) > 0
        order by max(case when s.verdict='OK' then s.submitted_at end) asc
        limit ${DECAY_CANDIDATE_CAP}`,
      [userId],
    );

    const scored = solvedRes.rows.map((r) => {
      const itemId = `${r.platform}:${r.pid}`;
      const lastOk = r.last_ok ? new Date(r.last_ok) : null;
      const daysSinceSolved = lastOk ? Math.max(0, Math.floor((now - lastOk.getTime()) / 86_400_000)) : null;
      let tags: string[] = [];
      try { const p = typeof r.tags === 'string' ? JSON.parse(r.tags) : r.tags; if (Array.isArray(p)) tags = p.map(String); } catch { /* tagless */ }
      const t = topicFor(tags);

      // Forgetting curve: mostly how long ago they solved it, adjusted by how cold the
      // surrounding topic has gone, how weak they are at it, and how hard it was.
      const age = Math.min(1, (daysSinceSolved ?? 0) / 180);
      const topicStale = t?.stale ?? 0;
      const weak = t?.weak ?? 0.5;
      const decayScore = age * 0.45 + topicStale * 0.2 + weak * 0.25 + difficultyWeight(r.rating) * 0.1;

      const bits: string[] = [];
      if (daysSinceSolved != null) bits.push(`solved ${humanDays(daysSinceSolved)} ago`);
      if (t) {
        const td = topicStats.get(t.slug)?.daysSinceTouch ?? null;
        if (td != null && td >= 21) bits.push(`you have not touched ${t.label} in ${humanDays(td)}`);
        else if (weak >= 0.5) bits.push(`${t.label} is still a weak area`);
      }
      if (Number(r.attempts) > 2) bits.push(`it took you ${r.attempts} submissions`);

      return {
        itemId, platform: r.platform,
        // The CATEGORY is 'decay'; the sentence lives in `why`. (These were previously
        // conflated — `reason` carried prose, so clients could not switch on the kind.)
        reason: 'decay',
        why: bits.join(' · ') || 'worth a refresher',
        dueAt: new Date(now).toISOString(),
        reps: 0, name: r.name, url: r.url ?? platformProblemUrl(r.platform, r.pid),
        rating: r.rating, tags,
        lastSolvedAt: lastOk ? lastOk.toISOString() : null,
        daysSince: daysSinceSolved, daysSinceSolved,
        topic: t?.slug ?? null, topicLabel: t?.label ?? null,
        decayScore: Math.round(decayScore * 1000) / 1000,
        kind: 'decay' as const,
      };
    });

    scored.sort((a, b) =>
      (b.decayScore - a.decayScore) ||
      // Deterministic within the day: same user + same date ⇒ same order.
      (stableJitter(userId, day, a.itemId) - stableJitter(userId, day, b.itemId)));

    for (const c of scored) {
      if (out.length >= limit) break;
      if (seen.has(c.itemId)) continue;
      seen.add(c.itemId);
      out.push(c);
    }
  }
  return out.slice(0, limit);
}

/**
 * Record a revision review. quality 0-5 (SM-2). Reschedules the item.
 *
 * UPSERT, not UPDATE: decay candidates are computed on read and have no srs_state row yet, so
 * the previous plain UPDATE silently affected zero rows and the review was lost — the user
 * reviewed an item and it came straight back tomorrow. Reviewing is exactly the moment a
 * decay candidate should graduate into the persisted SM-2 schedule.
 */
export async function reviewRevision(userId: number, itemId: string, quality: number) {
  const q = Math.max(0, Math.min(5, quality | 0));
  const cur = await query<{ ease: number; interval_days: number; reps: number }>(
    `select ease, interval_days, reps from srs_state where user_id=$1 and item_type='problem' and item_id=$2`,
    [userId, itemId]);
  const existed = cur.rows.length > 0;
  const s = cur.rows[0] ?? { ease: 2.5, interval_days: 0, reps: 0 };
  let { ease, interval_days: interval, reps } = s;
  ease = Number(ease); interval = Number(interval); reps = Number(reps);
  if (q < 3) { reps = 0; interval = 1; }
  else {
    reps += 1;
    interval = reps === 1 ? 1 : reps === 2 ? 6 : Math.round(interval * ease);
    ease = Math.max(1.3, ease + (0.1 - (5 - q) * (0.08 + (5 - q) * 0.02)));
  }
  const dueAt = new Date(Date.now() + interval * 86_400_000); // portable: compute the due date in JS
  await query(
    `insert into srs_state (user_id, item_type, item_id, ease, interval_days, reps, due_at, reason)
     values ($1,'problem',$2,$3,$4,$5,$6,$7)
     ${upsert('user_id, item_type, item_id',
       'ease=excluded.ease, interval_days=excluded.interval_days, reps=excluded.reps, due_at=excluded.due_at',
       'ease=values(ease), interval_days=values(interval_days), reps=values(reps), due_at=values(due_at)')}`,
    [userId, itemId, ease, interval, reps, dueAt, existed ? null : 'decay_review']);
  return { itemId, nextInDays: interval, ease: Math.round(ease * 100) / 100, tracked: true };
}
