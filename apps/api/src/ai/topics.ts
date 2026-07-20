/**
 * The canonical DSA/CP topic curriculum — the *denominator* for coverage.
 *
 * `mastery` only ever holds tags the user has actually submitted to (see updateMastery),
 * so "topics I've never touched" can't be read from a table — it must be computed as
 * MASTER_TOPICS − (canonicalized mastery topics). Untouched topics are treated as
 * weaknesses so the mentor/daily-plan can steer the user toward genuine gaps, not just
 * the areas they already dabble in. Slugs are the canonicalTag() output space so they
 * line up with problem tags across platforms.
 */
import { query } from '../db.js';
import { canonicalTag } from './problemsets.js';

export interface MasterTopic { slug: string; label: string; group: string; }

export const MASTER_TOPICS: MasterTopic[] = [
  // Foundations
  { slug: 'array', label: 'Arrays', group: 'Foundations' },
  { slug: 'string', label: 'Strings', group: 'Foundations' },
  { slug: 'math', label: 'Math & Number Theory', group: 'Foundations' },
  { slug: 'sorting', label: 'Sorting', group: 'Foundations' },
  { slug: 'two-pointers', label: 'Two Pointers', group: 'Foundations' },
  { slug: 'sliding-window', label: 'Sliding Window', group: 'Foundations' },
  { slug: 'hash-table', label: 'Hashing / Hash Maps', group: 'Foundations' },
  { slug: 'bit-manipulation', label: 'Bit Manipulation', group: 'Foundations' },
  { slug: 'recursion', label: 'Recursion', group: 'Foundations' },
  { slug: 'simulation', label: 'Implementation / Simulation', group: 'Foundations' },
  // Searching & data structures
  { slug: 'binary-search', label: 'Binary Search', group: 'Data structures' },
  { slug: 'stack', label: 'Stacks', group: 'Data structures' },
  { slug: 'queue', label: 'Queues', group: 'Data structures' },
  { slug: 'linked-list', label: 'Linked Lists', group: 'Data structures' },
  { slug: 'heap-priority-queue', label: 'Heaps / Priority Queues', group: 'Data structures' },
  { slug: 'trie', label: 'Tries', group: 'Data structures' },
  { slug: 'union-find', label: 'Union-Find (DSU)', group: 'Data structures' },
  { slug: 'matrix', label: 'Matrix / Grid', group: 'Data structures' },
  { slug: 'advanced-data-structures', label: 'Advanced Data Structures (Segment Tree / BIT)', group: 'Data structures' },
  // Trees & graphs
  { slug: 'tree', label: 'Trees', group: 'Trees & graphs' },
  { slug: 'graph', label: 'Graphs', group: 'Trees & graphs' },
  { slug: 'depth-first-search', label: 'DFS', group: 'Trees & graphs' },
  { slug: 'breadth-first-search', label: 'BFS', group: 'Trees & graphs' },
  { slug: 'shortest-path', label: 'Shortest Paths', group: 'Trees & graphs' },
  // Algorithms
  { slug: 'dynamic-programming', label: 'Dynamic Programming', group: 'Algorithms' },
  { slug: 'greedy', label: 'Greedy', group: 'Algorithms' },
  { slug: 'backtracking', label: 'Backtracking', group: 'Algorithms' },
  { slug: 'divide-and-conquer', label: 'Divide & Conquer', group: 'Algorithms' },
  { slug: 'combinatorics', label: 'Combinatorics', group: 'Algorithms' },
  { slug: 'constructive-algorithms', label: 'Constructive Algorithms', group: 'Algorithms' },
];

export const TOPIC_GROUPS = ['Foundations', 'Data structures', 'Trees & graphs', 'Algorithms'];

export type CoverageStatus = 'strong' | 'learning' | 'weak' | 'untouched';
export interface TopicCoverage extends MasterTopic { solved: number; attempts: number; score: number; status: CoverageStatus; }

/** Aggregate raw mastery tags into the canonical space and score each master topic. */
export async function getCoverage(userId: number): Promise<{
  topics: TopicCoverage[];
  groups: { group: string; topics: TopicCoverage[] }[];
  summary: { total: number; strong: number; learning: number; weak: number; untouched: number; percent: number };
}> {
  const res = await query<{ topic: string; solved: number; attempts: number; score: number }>(
    'select topic, solved, attempts, score from mastery where user_id=$1', [userId]);
  // mastery.topic is the RAW platform tag — canonicalize + merge so "dp"/"graphs"/etc line up.
  const byCanon = new Map<string, { solved: number; attempts: number; score: number }>();
  for (const r of res.rows) {
    const c = canonicalTag(r.topic);
    const cur = byCanon.get(c) ?? { solved: 0, attempts: 0, score: 0 };
    cur.solved += Number(r.solved); cur.attempts += Number(r.attempts);
    cur.score = Math.max(cur.score, Number(r.score));
    byCanon.set(c, cur);
  }
  const topics: TopicCoverage[] = MASTER_TOPICS.map((t) => {
    const m = byCanon.get(t.slug);
    const solved = m?.solved ?? 0, score = m?.score ?? 0;
    let status: CoverageStatus;
    if (!m || solved === 0) status = 'untouched';
    else if (score >= 0.6) status = 'strong';
    else if (score >= 0.3 || solved >= 3) status = 'learning';
    else status = 'weak';
    return { ...t, solved, attempts: m?.attempts ?? 0, score: Math.round(score * 100) / 100, status };
  });
  const summary = {
    total: topics.length,
    strong: topics.filter((t) => t.status === 'strong').length,
    learning: topics.filter((t) => t.status === 'learning').length,
    weak: topics.filter((t) => t.status === 'weak').length,
    untouched: topics.filter((t) => t.status === 'untouched').length,
    percent: 0,
  };
  // "Covered" = at least learning (a couple of solves). Percent of the curriculum touched well.
  summary.percent = Math.round(((summary.strong + summary.learning) / summary.total) * 100);
  const groups = TOPIC_GROUPS.map((group) => ({ group, topics: topics.filter((t) => t.group === group) }));
  return { topics, groups, summary };
}

/** Canonical slugs the user has NOT solved anything in — genuine coverage gaps. */
export async function untouchedTopics(userId: number): Promise<MasterTopic[]> {
  const { topics } = await getCoverage(userId);
  return topics.filter((t) => t.status === 'untouched');
}
