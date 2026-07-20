/**
 * Per-platform problem catalogues for the mentor's suggestion engine.
 * Every source is public & keyless; results are cached in-memory (6h) and each
 * fetcher degrades to [] so suggestions never break the page.
 */

export interface CandidateProblem {
  platform: string;
  id: string; // platform problem id (CF "1934A", LC slug, GFG slug, AtCoder "abc138_a")
  name: string;
  rating: number | null; // numeric scale where the platform has one (CF/AtCoder)
  difficulty: string | null; // label where it doesn't (LC/GFG)
  tags: string[];
  url: string;
}

const UA = { 'User-Agent': 'Praxis/0.1' };
const TTL = 6 * 3600_000;

// ── Tag normalization ────────────────────────────────────────────────────────
// Praxis stores tags as the platform emitted them (CF names, LC topic names,
// GFG buckets). Normalize everything to a canonical key so weaknesses learned
// on one platform can target practice on another.
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const CANON: Record<string, string> = {
  'dp': 'dynamic-programming', 'graphs': 'graph', 'graph': 'graph', 'trees': 'tree', 'tree': 'tree',
  'strings': 'string', 'string': 'string', 'sortings': 'sorting', 'sorting': 'sorting',
  'binary-search': 'binary-search', 'two-pointers': 'two-pointers', 'hashing': 'hash-table',
  'hash': 'hash-table', 'hash-table': 'hash-table', 'bitmasks': 'bit-manipulation',
  'bit-magic': 'bit-manipulation', 'bit-manipulation': 'bit-manipulation',
  'dfs-and-similar': 'depth-first-search', 'number-theory': 'math', 'mathematical': 'math',
  'shortest-paths': 'shortest-path', 'data-structures': 'array', 'arrays': 'array',
  'searching': 'binary-search', 'divide-and-conquer': 'divide-and-conquer',
  'constructive-algorithms': 'greedy', 'implementation': 'simulation',
};
export function canonicalTag(raw: string): string {
  const s = slug(raw);
  return CANON[s] ?? s;
}

/** canonical tag → LeetCode topic slug (only where LC has that topic). */
const LC_TOPIC: Record<string, string> = {
  'dynamic-programming': 'dynamic-programming', 'graph': 'graph', 'tree': 'tree', 'string': 'string',
  'sorting': 'sorting', 'binary-search': 'binary-search', 'two-pointers': 'two-pointers',
  'hash-table': 'hash-table', 'bit-manipulation': 'bit-manipulation', 'greedy': 'greedy',
  'math': 'math', 'array': 'array', 'sliding-window': 'sliding-window', 'stack': 'stack',
  'queue': 'queue', 'heap-priority-queue': 'heap-priority-queue', 'linked-list': 'linked-list',
  'depth-first-search': 'depth-first-search', 'breadth-first-search': 'breadth-first-search',
  'backtracking': 'backtracking', 'trie': 'trie', 'union-find': 'union-find', 'matrix': 'matrix',
  'shortest-path': 'shortest-path', 'combinatorics': 'combinatorics', 'simulation': 'simulation',
  'divide-and-conquer': 'divide-and-conquer', 'recursion': 'recursion',
};
/** canonical tag → GFG explore category. */
const GFG_CATEGORY: Record<string, string> = {
  'dynamic-programming': 'Dynamic Programming', 'graph': 'Graph', 'tree': 'Tree', 'string': 'Strings',
  'sorting': 'Sorting', 'binary-search': 'Searching', 'greedy': 'Greedy', 'math': 'Mathematical',
  'hash-table': 'Hash', 'bit-manipulation': 'Bit Magic', 'array': 'Arrays', 'stack': 'Stack',
  'queue': 'Queue', 'heap-priority-queue': 'Heap', 'linked-list': 'Linked List', 'matrix': 'Matrix',
  'recursion': 'Recursion', 'backtracking': 'Backtracking',
};

// ── Codeforces ───────────────────────────────────────────────────────────────
let cfCache: { at: number; problems: CandidateProblem[] } | null = null;
export async function cfProblemset(): Promise<CandidateProblem[]> {
  if (cfCache && Date.now() - cfCache.at < TTL) return cfCache.problems;
  const res = await fetch('https://codeforces.com/api/problemset.problems', { headers: UA, signal: AbortSignal.timeout(8000) });
  const body = (await res.json()) as { status: string; result?: { problems: any[] } };
  const problems = (body.result?.problems ?? [])
    .filter((p) => p.rating && p.contestId)
    .map((p) => ({
      platform: 'codeforces', id: `${p.contestId}${p.index}`, name: p.name, rating: p.rating,
      difficulty: null, tags: p.tags ?? [],
      url: `https://codeforces.com/contest/${p.contestId}/problem/${p.index}`,
    }));
  cfCache = { at: Date.now(), problems };
  return problems;
}

// ── LeetCode ─────────────────────────────────────────────────────────────────
const lcCache = new Map<string, { at: number; problems: CandidateProblem[] }>();
/** Free problems for one topic slug (optionally difficulty-filtered), cached per query. */
export async function lcProblemsByTopic(topicSlug: string, difficulty?: 'EASY' | 'MEDIUM' | 'HARD'): Promise<CandidateProblem[]> {
  const key = `${topicSlug}:${difficulty ?? 'ALL'}`;
  const hit = lcCache.get(key);
  if (hit && Date.now() - hit.at < TTL) return hit.problems;
  try {
    const res = await fetch('https://leetcode.com/graphql', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Referer: 'https://leetcode.com', ...UA },
      body: JSON.stringify({
        query: `query($f:QuestionListFilterInput){
          questionList(categorySlug:"", limit:60, skip:0, filters:$f){
            data{ questionFrontendId title titleSlug difficulty acRate isPaidOnly topicTags{ name } }
          }
        }`,
        variables: { f: { tags: [topicSlug], ...(difficulty ? { difficulty } : {}) } },
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return [];
    const body = (await res.json()) as {
      data?: { questionList?: { data: {
        questionFrontendId: string; title: string; titleSlug: string; difficulty: string;
        acRate: number; isPaidOnly: boolean; topicTags: { name: string }[];
      }[] } };
    };
    const problems = (body.data?.questionList?.data ?? [])
      .filter((q) => !q.isPaidOnly)
      .map((q) => ({
        platform: 'leetcode', id: q.titleSlug, name: `${q.questionFrontendId}. ${q.title}`,
        rating: null, difficulty: q.difficulty,
        tags: q.topicTags.map((t) => t.name),
        url: `https://leetcode.com/problems/${q.titleSlug}/`,
      }));
    lcCache.set(key, { at: Date.now(), problems });
    return problems;
  } catch {
    return [];
  }
}

// ── GeeksforGeeks ────────────────────────────────────────────────────────────
const gfgCache = new Map<string, { at: number; problems: CandidateProblem[] }>();
/** One explore page (20 problems) for a category, popularity-sorted. */
export async function gfgProblemsByCategory(category: string): Promise<CandidateProblem[]> {
  const hit = gfgCache.get(category);
  if (hit && Date.now() - hit.at < TTL) return hit.problems;
  try {
    const url = `https://practiceapi.geeksforgeeks.org/api/vr/problems/?pageMode=explore&page=1&sortBy=submissions&category=${encodeURIComponent(category)}`;
    const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(8000) });
    if (!res.ok) return [];
    const body = (await res.json()) as { results?: {
      problem_name: string; slug: string; difficulty: string; accuracy: string;
      problem_url: string; tags?: { topic_tags?: string[] };
    }[] };
    const problems = (body.results ?? []).map((p) => ({
      platform: 'gfg', id: p.slug, name: p.problem_name, rating: null,
      difficulty: p.difficulty ?? null,
      tags: p.tags?.topic_tags ?? [],
      url: p.problem_url || `https://www.geeksforgeeks.org/problems/${p.slug}/1`,
    }));
    gfgCache.set(category, { at: Date.now(), problems });
    return problems;
  } catch {
    return [];
  }
}

// ── AtCoder (kenkoooo difficulty models; no topic tags exist) ────────────────
let atcCache: { at: number; problems: CandidateProblem[] } | null = null;
export async function atcoderProblemset(): Promise<CandidateProblem[]> {
  if (atcCache && Date.now() - atcCache.at < TTL) return atcCache.problems;
  const [pRes, mRes] = await Promise.all([
    fetch('https://kenkoooo.com/atcoder/resources/problems.json', { headers: UA, signal: AbortSignal.timeout(8000) }),
    fetch('https://kenkoooo.com/atcoder/resources/problem-models.json', { headers: UA, signal: AbortSignal.timeout(8000) }),
  ]);
  if (!pRes.ok || !mRes.ok) return [];
  const list = (await pRes.json()) as { id: string; contest_id: string; name: string }[];
  const models = (await mRes.json()) as Record<string, { difficulty?: number }>;
  const problems = list
    .map((p) => {
      const d = models[p.id]?.difficulty;
      return d == null ? null : {
        platform: 'atcoder', id: p.id, name: p.name,
        rating: Math.max(0, Math.round(d)), difficulty: null, tags: [] as string[],
        url: `https://atcoder.jp/contests/${p.contest_id}/tasks/${p.id}`,
      };
    })
    .filter((p): p is NonNullable<typeof p> => p !== null);
  atcCache = { at: Date.now(), problems };
  return problems;
}

export function lcTopicFor(canonical: string): string | null { return LC_TOPIC[canonical] ?? null; }
export function gfgCategoryFor(canonical: string): string | null { return GFG_CATEGORY[canonical] ?? null; }
