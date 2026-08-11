/**
 * Per-platform problem catalogues for the mentor's suggestion engine.
 * Every source is public & keyless and results are cached in-memory (6h).
 *
 * These fetchers THROW on failure — they used to return [] instead, and that was the bug that
 * made the whole product look Codeforces-obsessed. An unreachable LeetCode/GfG/AtCoder is
 * indistinguishable from "that platform has nothing left for you" once the error is swallowed,
 * so the suggestion round-robin quietly collapsed onto whichever source was still up — always
 * Codeforces, whose problemset endpoint is by far the most reliable of the four. Callers must
 * catch and REPORT (see runSource() in mentor.ts); no call site may discard the reason.
 */

export interface CandidateProblem {
  platform: string;
  id: string; // platform problem id (CF "1934A", LC slug, GFG slug, AtCoder "abc138_a")
  name: string;
  rating: number | null; // numeric scale where the platform has one (CF/AtCoder)
  difficulty: string | null; // label where it doesn't (LC/GFG)
  tags: string[];
  url: string;
  /**
   * Share of submissions that were accepted, 0–100, or null where the platform publishes nothing.
   *
   * This is a HARDNESS signal independent of the difficulty label: a "Medium" that only 28% of
   * attempts solve is where the obvious idea fails, which is exactly the kind of problem a senior
   * interview should reach for. LeetCode (acRate) and GfG (accuracy) both return it and we used to
   * drop it on the floor at the map step. Codeforces publishes solvedCount, not a rate, and
   * AtCoder publishes neither — both stay null rather than inventing a number, so callers must
   * treat null as "unknown", never as "hard".
   */
  acceptance: number | null;
}

/** Percent in 0–100 from whatever a platform hands back, or null if it isn't a usable number. */
function pctOrNull(v: unknown): number | null {
  const n = typeof v === 'string' ? Number(v.replace('%', '').trim()) : Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 100) return null;
  return Math.round(n * 10) / 10;
}

const UA = { 'User-Agent': 'Praxis/0.1' };
const TTL = 6 * 3600_000;

/**
 * Every platform this module can serve a problem catalogue for. Declared here (a leaf module)
 * so the plan builder, the suggestion engine and the settings validator all agree on the same
 * slugs without importing each other.
 */
export const SUGGESTABLE_PLATFORMS = ['codeforces', 'atcoder', 'leetcode', 'gfg'] as const;
export type SuggestablePlatform = (typeof SUGGESTABLE_PLATFORMS)[number];
export function isSuggestable(p: unknown): p is SuggestablePlatform {
  return (SUGGESTABLE_PLATFORMS as readonly string[]).includes(String(p ?? '').toLowerCase());
}

// ── Problem-id normalization ─────────────────────────────────────────────────
/**
 * THE canonical form of a platform problem id. Every "have I already done this?" check
 * must run through here, on BOTH sides of the comparison.
 *
 * Ids reach us from two independent directions that were never reconciled:
 *   • the catalogue fetchers above (CF `contestId+index`, LC titleSlug, GFG slug, AtCoder id)
 *   • `submissions.platform_problem_id`, written by the platform sync adapters — and, for
 *     hint/reveal flows, by whatever the user typed into the box (a URL, `1847/B`, `cf1847b`).
 * A byte-exact `Set.has()` between the two silently fails on any of those spellings, and a
 * failed exclusion does not look like a bug — it looks like a recommendation. Hence one
 * helper, used everywhere, rather than per-call-site `.toUpperCase()` patches.
 *
 * Normalization is idempotent: normalize(normalize(x)) === normalize(x).
 */
export function normalizeProblemId(platform: string, raw: unknown): string {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  switch (String(platform || '').toLowerCase()) {
    case 'codeforces': {
      // "1847B" | "1847/B" | "1847 b" | "1847-B2" | "cf1847b" | a contest URL → "1847B".
      const url = s.match(/codeforces\.com\/(?:contest|problemset\/problem)\/(\d+)\/(?:problem\/)?([A-Za-z]\d*)/i);
      if (url) return `${url[1]}${url[2].toUpperCase()}`;
      const m = s.replace(/^cf[\s_-]?/i, '').match(/^(\d+)[\s/_-]*([A-Za-z]\d*)$/);
      return m ? `${m[1]}${m[2].toUpperCase()}` : s.toUpperCase();
    }
    case 'leetcode': {
      const m = s.match(/leetcode\.(?:com|cn)\/problems\/([^/?#]+)/i);
      return (m ? m[1] : s).toLowerCase();
    }
    case 'gfg': {
      const m = s.match(/geeksforgeeks\.org\/problems\/([^/?#]+)/i);
      return (m ? m[1] : s).toLowerCase();
    }
    case 'atcoder': {
      const m = s.match(/atcoder\.jp\/contests\/[^/]+\/tasks\/([^/?#]+)/i);
      return (m ? m[1] : s).toLowerCase();
    }
    default:
      return s;
  }
}

/** `platform:normalizedId` — the cross-platform identity of one problem. */
export function problemKey(platform: string, id: unknown): string {
  return `${String(platform || '').toLowerCase()}:${normalizeProblemId(platform, id)}`;
}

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
  'shortest-paths': 'shortest-path', 'arrays': 'array',
  'searching': 'binary-search', 'divide-and-conquer': 'divide-and-conquer',
  'implementation': 'simulation',
  // Codeforces' "data structures" means segment tree / BIT / DSU — NOT plain arrays. Folding
  // it into `array` inflated a foundations topic while hiding a genuine advanced-DS gap.
  'data-structures': 'advanced-data-structures', 'segment-tree': 'advanced-data-structures',
  'binary-indexed-tree': 'advanced-data-structures', 'ordered-set': 'advanced-data-structures',
  // GfG's own topic_tags spell it singular ("Advanced Data Structure").
  'advanced-data-structure': 'advanced-data-structures',
  'dsu': 'union-find', 'disjoint-set-union': 'union-find',
  // "constructive algorithms" (build a witness satisfying the constraints) is its own skill:
  // it is not greedy, and folding it there both inflated greedy and erased the topic.
  'constructive-algorithms': 'constructive-algorithms',
};
export function canonicalTag(raw: string): string {
  const s = slug(raw);
  return CANON[s] ?? s;
}

/**
 * Bucket for submissions whose problem carries NO topic tags. Tag-based aggregates use a LEFT
 * join so these rows survive the join; they land here so "untagged history" is an explicit,
 * reportable quantity rather than silently missing from every skill number.
 */
export const UNTAGGED_TAG = '__untagged__';

/**
 * Tags that are difficulty buckets or platform meta, never skills. Lives here beside
 * canonicalTag so that every consumer — mastery, coverage, the mentor, the dashboard — filters
 * on the SAME list; it previously sat in mentor.ts, so updateMastery happily persisted these as
 * topics and only the mentor knew to ignore them. Both raw and canonical spellings are listed
 * (`*special` slugs to `special`).
 */
export const NON_TOPIC_TAGS = new Set([
  'school', 'basic', 'easy', 'medium', 'hard', 'general', '*special', 'special',
]);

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
  if (!res.ok) throw new Error(`codeforces problemset HTTP ${res.status}`);
  const body = (await res.json()) as { status: string; result?: { problems: any[] } };
  const problems = (body.result?.problems ?? [])
    .filter((p) => p.rating && p.contestId)
    .map((p) => ({
      platform: 'codeforces', id: `${p.contestId}${p.index}`, name: p.name, rating: p.rating,
      difficulty: null, tags: p.tags ?? [],
      url: `https://codeforces.com/contest/${p.contestId}/problem/${p.index}`,
      // CF publishes problemStatistics.solvedCount, which is POPULARITY (how many people solved it),
      // not an acceptance rate — a heavily-attempted easy problem outscores an obscure hard one.
      // CF already ships a calibrated `rating`, a strictly better hardness signal, so leave this
      // null rather than derive a number that would mean something different from LC/GfG's.
      acceptance: null as number | null,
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
  {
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
    if (!res.ok) throw new Error(`leetcode graphql HTTP ${res.status}${res.status === 403 ? ' (Cloudflare/bot check)' : ''}`);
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
        // acRate was already being fetched and then thrown away here.
        acceptance: pctOrNull(q.acRate),
      }));
    lcCache.set(key, { at: Date.now(), problems });
    return problems;
  }
}

// ── GeeksforGeeks ────────────────────────────────────────────────────────────
const gfgCache = new Map<string, { at: number; problems: CandidateProblem[] }>();
/** One explore page (20 problems) for a category, popularity-sorted. */
export async function gfgProblemsByCategory(category: string): Promise<CandidateProblem[]> {
  const hit = gfgCache.get(category);
  if (hit && Date.now() - hit.at < TTL) return hit.problems;
  {
    const url = `https://practiceapi.geeksforgeeks.org/api/vr/problems/?pageMode=explore&page=1&sortBy=submissions&category=${encodeURIComponent(category)}`;
    const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`gfg practice API HTTP ${res.status}`);
    const body = (await res.json()) as { results?: {
      problem_name: string; slug: string; difficulty: string; accuracy: string;
      problem_url: string; tags?: { topic_tags?: string[] };
    }[] };
    const problems = (body.results ?? []).map((p) => ({
      platform: 'gfg', id: p.slug, name: p.problem_name, rating: null,
      difficulty: p.difficulty ?? null,
      tags: p.tags?.topic_tags ?? [],
      url: p.problem_url || `https://www.geeksforgeeks.org/problems/${p.slug}/1`,
      // GfG returns accuracy as a string percentage; it was parsed into the type and then dropped.
      acceptance: pctOrNull(p.accuracy),
    }));
    gfgCache.set(category, { at: Date.now(), problems });
    return problems;
  }
}

// ── GeeksforGeeks (company-tagged) ───────────────────────────────────────────
/**
 * Problems GfG itself tags with a company.
 *
 * Why this source and not a LeetCode company dataset: every sizeable LeetCode company→problem
 * mapping is scraped Premium data. The popular GitHub mirrors carry no licence at all
 * (all-rights-reserved by default), the one MIT repo could not relicense the underlying mapping and
 * is frozen at 2022, and LeetCode's own `companyTags` field returns null anonymously — silently, as
 * a 200 with no error, which is the worst possible failure mode. GfG publishes its own company tags
 * on a public, cookie-free endpoint we already call, so this is both first-party and current.
 *
 * The param is SINGULAR `company=`. Unknown params are silently DROPPED by this API rather than
 * rejected: `company_tags=Amazon` returns the full unfiltered 3045-problem set with a 200, which
 * looks like a working filter and is not. Verified: company=Amazon → 602, company=Google → 174,
 * unfiltered → 3045.
 */
const gfgCompanyCache = new Map<string, { at: number; problems: CandidateProblem[] }>();
export async function gfgProblemsByCompany(company: string, pages = 2): Promise<CandidateProblem[]> {
  const key = company.toLowerCase();
  const hit = gfgCompanyCache.get(key);
  if (hit && Date.now() - hit.at < TTL) return hit.problems;
  const out: CandidateProblem[] = [];
  for (let page = 1; page <= Math.max(1, pages); page++) {
    const url = `https://practiceapi.geeksforgeeks.org/api/vr/problems/?pageMode=explore&page=${page}`
      + `&company=${encodeURIComponent(company)}`;
    const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(9000) });
    if (!res.ok) throw new Error(`gfg company API HTTP ${res.status}`);
    const body = (await res.json()) as { results?: any[]; next?: number | null };
    const rows = body.results ?? [];
    for (const p of rows) {
      out.push({
        platform: 'gfg', id: p.slug, name: p.problem_name, rating: null,
        difficulty: p.difficulty ?? null,
        tags: p.tags?.topic_tags ?? [],
        url: p.problem_url || `https://www.geeksforgeeks.org/problems/${p.slug}/1`,
        acceptance: pctOrNull(p.accuracy),
      });
    }
    if (!body.next || !rows.length) break;
  }
  gfgCompanyCache.set(key, { at: Date.now(), problems: out });
  return out;
}

/**
 * Companies worth offering even when a page sample misses them.
 *
 * Discovery alone is not enough: sampling 8 pages surfaces ~31 names and still misses Google,
 * which has 174 company-tagged problems. The explore feed is ordered by submissions, so a company
 * can be well represented overall yet absent from the first few hundred rows. These are seeded and
 * then unioned with whatever discovery finds; each is verified against the API before being shown,
 * so a name that returns nothing never reaches the user.
 */
const SEED_COMPANIES = [
  // Verified against the API — each returns a filtered, non-empty set. "Meta" is deliberately
  // absent: GfG still tags those problems "Facebook", and company=Meta returns 0.
  'Amazon', 'Google', 'Microsoft', 'Adobe', 'Apple', 'Facebook', 'Bloomberg', 'Goldman Sachs',
  'Morgan Stanley', 'Oracle', 'Samsung', 'Salesforce', 'Uber', 'Walmart', 'Visa', 'Cisco',
  'Flipkart', 'Paytm', 'Zoho', 'TCS', 'Wipro', 'Infosys', 'Accenture', 'MakeMyTrip',
  'Ola Cabs', 'Snapdeal', 'SAP Labs', 'VMWare', 'Qualcomm', 'Intuit', 'PayPal', 'Directi',
];

/**
 * Company names harvested from the tags of problems we have already fetched, unioned with the
 * seed list. GfG exposes no company-directory endpoint (/api/vr/company/ is a 404), so the
 * vocabulary has to be discovered from problem rows — every row carries `company_tags` even when
 * unfiltered.
 */
let companyCache: { at: number; names: string[] } | null = null;
export async function gfgKnownCompanies(pages = 6): Promise<string[]> {
  if (companyCache && Date.now() - companyCache.at < TTL) return companyCache.names;
  const set = new Set<string>(SEED_COMPANIES);
  for (let page = 1; page <= Math.max(1, pages); page++) {
    const url = `https://practiceapi.geeksforgeeks.org/api/vr/problems/?pageMode=explore&page=${page}`;
    const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(9000) });
    // Partial results beat none: keep whatever earlier pages produced rather than failing the
    // whole company picker because page 6 timed out.
    if (!res.ok) break;
    const body = (await res.json()) as { results?: { tags?: { company_tags?: string[] } }[]; next?: number | null };
    for (const p of body.results ?? []) for (const c of p.tags?.company_tags ?? []) set.add(c);
    if (!body.next) break;
  }
  const names = [...set].sort();
  if (names.length) companyCache = { at: Date.now(), names };
  return names;
}

// ── AtCoder (kenkoooo difficulty models; no topic tags exist) ────────────────
let atcCache: { at: number; problems: CandidateProblem[] } | null = null;
export async function atcoderProblemset(): Promise<CandidateProblem[]> {
  if (atcCache && Date.now() - atcCache.at < TTL) return atcCache.problems;
  const [pRes, mRes] = await Promise.all([
    fetch('https://kenkoooo.com/atcoder/resources/problems.json', { headers: UA, signal: AbortSignal.timeout(8000) }),
    fetch('https://kenkoooo.com/atcoder/resources/problem-models.json', { headers: UA, signal: AbortSignal.timeout(8000) }),
  ]);
  if (!pRes.ok || !mRes.ok) throw new Error(`atcoder (kenkoooo) HTTP ${pRes.ok ? mRes.status : pRes.status}`);
  const list = (await pRes.json()) as { id: string; contest_id: string; name: string }[];
  const models = (await mRes.json()) as Record<string, { difficulty?: number }>;
  const problems = list
    .map((p) => {
      const d = models[p.id]?.difficulty;
      return d == null ? null : {
        platform: 'atcoder', id: p.id, name: p.name,
        rating: Math.max(0, Math.round(d)), difficulty: null, tags: [] as string[],
        url: `https://atcoder.jp/contests/${p.contest_id}/tasks/${p.id}`,
        // kenkoooo publishes an estimated difficulty, not an acceptance rate.
        acceptance: null as number | null,
      };
    })
    .filter((p): p is NonNullable<typeof p> => p !== null);
  atcCache = { at: Date.now(), problems };
  return problems;
}

export function lcTopicFor(canonical: string): string | null { return LC_TOPIC[canonical] ?? null; }
export function gfgCategoryFor(canonical: string): string | null { return GFG_CATEGORY[canonical] ?? null; }
