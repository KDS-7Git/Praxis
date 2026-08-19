/**
 * What has to be learned before what.
 *
 * ── The bug this exists to fix ──────────────────────────────────────────────
 * `buildMonth` ordered the month's topics by coverage status alone:
 *
 *     const rank = { weak: 0, untouched: 1, learning: 2, strong: 3 };
 *     pool = base.sort((a, b) => (rank[a.status] - rank[b.status]) || (a.solved - b.solved));
 *
 * Nothing else. Not difficulty, not dependency — `MASTER_TOPICS.group`, the one field that encodes
 * a ladder (Foundations → Data structures → Trees & graphs → Algorithms), is read by the coverage
 * PAGE and by nothing in the planner.
 *
 * The consequence is not subtle, and it is not hypothetical. Fetched from the running app for the
 * real user's account, the plan for 2026-08 read:
 *
 *     W31  sliding-window(weak)  bit-manipulation(weak)  recursion(weak)  stack(weak)
 *     W32  advanced-data-structures(weak)  divide-and-conquer(weak)  combinatorics(weak)  queue(untouched)
 *     W33  linked-list(untouched)  trie(untouched)  tree(untouched)  backtracking(untouched)
 *     …
 *
 * Segment trees and Fenwick trees in week 2. Trees in week 3. The plan schedules the data structure
 * a fortnight before the structure it is built out of, and it does so for a mechanical reason: one
 * incidental solve moves a topic from `untouched` to `weak`, and `weak` outranks `untouched`
 * unconditionally. So the more advanced topic a learner has dabbled in outranks the foundation they
 * have not touched at all — the ordering is not merely unproven, it is inverted by construction,
 * and it inverts hardest exactly where the learner is furthest out of their depth.
 *
 * ── The fix ────────────────────────────────────────────────────────────────
 * A dependency graph, and a scheduler that respects it while keeping the original intent.
 *
 * The intent was right: attack weakness first. What was missing is that "attack weakness first"
 * has to mean "attack the weakest thing you are READY for". So this is not a re-sort — it is
 * Kahn's algorithm with the old comparator as the tie-break. At each step, among the topics whose
 * prerequisites are all satisfied, take the one the old sort would have taken. A topic is never
 * emitted before a prerequisite that is also on the plan.
 *
 * That preserves every property the old ordering had that was worth having, and adds the one it
 * lacked. On the plan above it moves `tree` ahead of `advanced-data-structures` and `trie`, and
 * leaves the rest of week 1 alone.
 *
 * ── Why the edges are shaped the way they are ──────────────────────────────
 * Each edge answers one question: could a learner solve a typical problem tagged X without already
 * understanding Y? Only a NO gets an edge. That keeps the graph sparse and the ordering honest —
 * a graph with an edge for every plausible relationship degenerates into "do the syllabus in
 * order", which is the thing a coverage-driven planner exists not to do.
 *
 * Deliberately absent, as examples of the discipline:
 *   • greedy ← sorting. Plenty of greedy problems never sort anything.
 *   • dynamic-programming ← math. DP needs recursion, not number theory.
 *   • two-pointers ← binary-search. Adjacent techniques, neither required for the other.
 */
import { MASTER_TOPICS, type CoverageStatus, type TopicCoverage } from './topics.js';

/**
 * `topic → the topics it genuinely requires`.
 *
 * Slugs are the canonicalTag() space, matching MASTER_TOPICS. A topic absent from this map has no
 * prerequisites and is a root of the graph.
 */
export const PREREQS: Record<string, string[]> = {
  // ── Foundations: almost everything is a root. These are what other things need. ──
  'two-pointers': ['array'],
  'sliding-window': ['array', 'two-pointers'],
  'hash-table': ['array'],
  sorting: ['array'],

  // ── Searching & data structures ──
  'binary-search': ['array', 'sorting'],
  queue: ['array'],
  stack: ['array'],
  'linked-list': ['array'],
  matrix: ['array'],
  // A heap is a tree in an array, and every use of one (top-k, scheduling) is a tree argument.
  'heap-priority-queue': ['array', 'tree'],
  // A trie is a tree over an alphabet — you cannot reason about one without both parts.
  trie: ['tree', 'string'],
  'union-find': ['array'],
  // Segment trees and Fenwick trees. THE edge that the live plan violated.
  'advanced-data-structures': ['tree', 'recursion', 'array'],

  // ── Trees & graphs ──
  tree: ['recursion'],
  graph: ['array'],
  'depth-first-search': ['graph', 'recursion'],
  'breadth-first-search': ['graph', 'queue'],
  'shortest-path': ['graph', 'breadth-first-search', 'heap-priority-queue'],

  // ── Algorithms ──
  recursion: [],
  backtracking: ['recursion'],
  'divide-and-conquer': ['recursion'],
  'dynamic-programming': ['recursion'],
  combinatorics: ['math'],
  greedy: [],
  'constructive-algorithms': [],
  'bit-manipulation': [],
  simulation: [],
  string: [],
  array: [],
  math: [],
};

const KNOWN = new Set(MASTER_TOPICS.map((t) => t.slug));

/**
 * Every prerequisite, transitively. Used by the readiness explanation and by the tests that keep
 * the graph acyclic.
 */
export function allPrereqs(slug: string, seen = new Set<string>()): Set<string> {
  for (const p of PREREQS[slug] ?? []) {
    if (seen.has(p)) continue;
    seen.add(p);
    allPrereqs(p, seen);
  }
  return seen;
}

/**
 * Longest prerequisite chain ending at `slug`. Roots are 0.
 *
 * Not used for ordering — ordering is the scheduler below, which only respects REAL edges. This is
 * for display ("foundation" vs "builds on four other topics") and for the acyclicity test.
 */
export function depth(slug: string, memo = new Map<string, number>()): number {
  const hit = memo.get(slug);
  if (hit !== undefined) return hit;
  memo.set(slug, 0); // cycle guard: a cycle resolves to 0 rather than recursing forever
  const d = (PREREQS[slug] ?? []).reduce((mx, p) => Math.max(mx, depth(p, memo) + 1), 0);
  memo.set(slug, d);
  return d;
}

/** Prerequisites of `slug` that this learner has not reached `learning` on yet. */
export function unmetPrereqs(slug: string, status: Map<string, CoverageStatus>): string[] {
  return (PREREQS[slug] ?? []).filter((p) => {
    const s = status.get(p);
    return s === 'untouched' || s === 'weak';
  });
}

/**
 * Order a month's topic pool so nothing is scheduled before something it depends on.
 *
 * Kahn's algorithm, with the ORIGINAL comparator as the tie-break — that is the whole design. The
 * old ordering is preserved wherever the graph does not object, so this is a constraint added to
 * the existing plan rather than a different plan.
 *
 * A topic's prerequisite is "satisfied" when it is not in the pool at all (the learner is already
 * strong on it, or it is off the curriculum) or when it has already been emitted.
 *
 * `compare` is injected rather than hardcoded so the caller keeps ownership of priority — the
 * regenerate path shuffles within status tiers, and that must keep working.
 */
export function scheduleByReadiness<T extends { slug: string }>(
  pool: T[],
  compare: (a: T, b: T) => number,
): T[] {
  const inPool = new Map(pool.map((t) => [t.slug, t]));
  const emitted = new Set<string>();
  const out: T[] = [];
  const remaining = [...pool].sort(compare);

  const ready = (t: T) => (PREREQS[t.slug] ?? []).every((p) => !inPool.has(p) || emitted.has(p));

  while (remaining.length) {
    let i = remaining.findIndex(ready);
    if (i === -1) {
      // Nothing is ready: the pool contains a dependency cycle, or an edge points at a topic that
      // is in the pool and can never become ready. Neither should happen — the unit tests assert
      // the graph is acyclic — but a planner that deadlocks is far worse than one that degrades.
      // Take the highest-priority remaining topic and carry on; the result is the old ordering for
      // the rest, which is exactly what we had before this module existed.
      console.warn('[prereq] no schedulable topic — falling back to priority order for the remainder:',
        remaining.map((t) => t.slug).join(', '));
      i = 0;
    }
    const [t] = remaining.splice(i, 1);
    emitted.add(t.slug);
    out.push(t);
  }
  return out;
}

/**
 * A sentence saying WHY a topic sits where it does.
 *
 * The planner used to be silent about its reasoning, which made an inverted plan indistinguishable
 * from a considered one. Naming the dependency is what lets a learner disagree with it.
 */
export function readinessNote(slug: string, status: Map<string, CoverageStatus>): string | null {
  const unmet = unmetPrereqs(slug, status);
  if (!unmet.length) return null;
  const labels = unmet.map((p) => MASTER_TOPICS.find((t) => t.slug === p)?.label ?? p);
  return `Scheduled after ${labels.join(' and ')} — this builds directly on ${unmet.length > 1 ? 'those' : 'that'}.`;
}

/**
 * Every edge whose endpoints are both real topics. The tests use this; so would any future UI that
 * wants to draw the graph.
 */
export function edges(): { from: string; to: string }[] {
  const out: { from: string; to: string }[] = [];
  for (const [to, froms] of Object.entries(PREREQS)) {
    for (const from of froms) out.push({ from, to });
  }
  return out;
}

/** Slugs referenced by the graph that are not in MASTER_TOPICS — a typo guard for the tests. */
export function unknownSlugs(): string[] {
  const bad = new Set<string>();
  for (const [to, froms] of Object.entries(PREREQS)) {
    if (!KNOWN.has(to)) bad.add(to);
    for (const f of froms) if (!KNOWN.has(f)) bad.add(f);
  }
  return [...bad];
}

/** Convenience: the status map the functions above take, built from a coverage report. */
export const statusMap = (topics: TopicCoverage[]): Map<string, CoverageStatus> =>
  new Map(topics.map((t) => [t.slug, t.status]));
