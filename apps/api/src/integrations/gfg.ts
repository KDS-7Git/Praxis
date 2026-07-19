import type {
  ActivityDay, AuthCredential, CanonicalSubmission, PlatformAdapter, ProblemMeta, Profile, RatingPoint, UpcomingContest,
} from './adapter.js';

/**
 * GeeksforGeeks has no official public API, but the profile page's own backing
 * endpoints are public and cookie-free:
 *   - authapi.geeksforgeeks.org/api-get/user-profile-info/  → profile (score, solved, created)
 *   - practiceapi.geeksforgeeks.org/api/v1/user/problems/submissions/ (POST)
 *       {handle, year:'', month:''}                          → full solved list w/ timestamps
 *       {handle, requestType:'getYearwiseUserSubmissions', year} → per-day counts (heatmap)
 * This adapter degrades gracefully: any failure yields an empty-but-valid result.
 */
const UA = { 'User-Agent': 'Mozilla/5.0 (Praxis)' };
const PROFILE_API = 'https://authapi.geeksforgeeks.org/api-get/user-profile-info/';
const SUBMISSIONS_API = 'https://practiceapi.geeksforgeeks.org/api/v1/user/problems/submissions/';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface GfgProfileInfo {
  name: string | null;
  profile_image_url: string | null;
  created_date: string | null; // "2017-03-22 06:55:07"
  score: number | null;
  total_problems_solved: number | null;
  institute_rank: number | null;
}

async function fetchProfileInfo(handle: string): Promise<GfgProfileInfo | null> {
  try {
    const res = await fetch(`${PROFILE_API}?handle=${encodeURIComponent(handle)}`, { headers: UA });
    if (!res.ok) return null;
    const body = (await res.json()) as { data?: GfgProfileInfo };
    return body.data ?? null;
  } catch {
    return null;
  }
}

async function postSubmissionsApi<T>(payload: Record<string, string>): Promise<T | null> {
  try {
    const res = await fetch(SUBMISSIONS_API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...UA },
      body: JSON.stringify(payload),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { status?: string; result?: T };
    return body.status === 'success' ? (body.result ?? null) : null;
  } catch {
    return null;
  }
}

/** GfG timestamps ("YYYY-MM-DD HH:MM:SS") are IST — convert to a real ISO instant. */
function istToIso(t: string | undefined): string | null {
  if (!t || !/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(t)) return null;
  const d = new Date(t.replace(' ', 'T') + '+05:30');
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

interface GfgSolvedEntry { slug: string; pname: string; lang: string; user_subtime: string; }

const stripHtml = (html: string) =>
  html.replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ').trim();

// Compare names with ALL punctuation/spacing removed ("Kadane's Algorithm" ≡ "kadanes algorithm").
const normName = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');

/**
 * GfG problems have no numbers — the canonical identifier is the practice SLUG
 * (e.g. "kadanes-algorithm-1587115620"). Resolve loose input to a slug:
 * URL → slug directly; slug shape → as-is; otherwise the explore API's
 * relevance search, picking the closest name match.
 */
async function resolveGfgSlug(input: string): Promise<string | null> {
  const s = input.trim();
  const urlMatch = /geeksforgeeks\.org\/problems\/([^/?#]+)/.exec(s);
  if (urlMatch) return urlMatch[1];
  if (/^[a-z0-9]+(-[a-z0-9]+)+$/.test(s)) return s; // already slug-shaped
  try {
    const res = await fetch(
      `https://practiceapi.geeksforgeeks.org/api/vr/problems/?pageMode=explore&page=1&search=${encodeURIComponent(s)}`,
      { headers: UA },
    );
    if (!res.ok) return null;
    const body = (await res.json()) as { results?: { problem_name: string; slug: string }[] };
    const list = body.results ?? [];
    if (!list.length) return null;
    const target = normName(s);
    return (
      list.find((p) => normName(p.problem_name) === target)?.slug ??
      list.find((p) => normName(p.problem_name).includes(target))?.slug ??
      list[0].slug
    );
  } catch {
    return null;
  }
}

/** Full metadata for one problem slug: name, difficulty, topic tags, statement. */
async function fetchGfgProblemDetail(slugId: string): Promise<ProblemMeta | null> {
  try {
    const res = await fetch(`https://practiceapi.geeksforgeeks.org/api/latest/problems/${encodeURIComponent(slugId)}/`, { headers: UA });
    if (!res.ok) return null;
    const body = (await res.json()) as { results?: {
      problem_name: string; slug: string; difficulty: string;
      tags?: { topic_tags?: string[] }; problem_question?: string;
    } };
    const p = body.results;
    if (!p?.slug) return null;
    return {
      problem: {
        platform: 'gfg', platformProblemId: p.slug, name: p.problem_name,
        rating: null, tags: p.tags?.topic_tags ?? [],
        url: `https://www.geeksforgeeks.org/problems/${p.slug}/1`,
      },
      difficulty: p.difficulty ?? null,
      statement: p.problem_question ? stripHtml(p.problem_question).slice(0, 1600) : null,
    };
  } catch {
    return null;
  }
}

export const gfgAdapter: PlatformAdapter = {
  id: 'gfg',

  async fetchProfile({ handle }: AuthCredential): Promise<Profile> {
    const empty: Profile = { handle, displayName: null, rating: null, maxRating: null, rank: null, avatar: null };
    const info = await fetchProfileInfo(handle);
    if (!info) return empty;
    return {
      ...empty,
      displayName: info.name ?? null,
      rating: info.score != null ? Number(info.score) : null, // coding score
      maxRating: info.total_problems_solved != null ? Number(info.total_problems_solved) : null, // solved snapshot
      rank: info.institute_rank != null ? `#${info.institute_rank} institute` : null,
      avatar: info.profile_image_url ?? null,
    };
  },

  /**
   * Full accepted-problem history (public, no cookie): one entry per solved problem
   * with the accepted submission's language and timestamp, bucketed by difficulty.
   */
  async fetchSubmissions({ handle }: AuthCredential, max = 3000): Promise<CanonicalSubmission[]> {
    const result = await postSubmissionsApi<Record<string, Record<string, GfgSolvedEntry>>>(
      { handle, year: '', month: '' },
    );
    if (!result) return [];
    const out: CanonicalSubmission[] = [];
    for (const [difficulty, entries] of Object.entries(result)) {
      if (typeof entries !== 'object' || entries === null) continue;
      for (const [pid, e] of Object.entries(entries)) {
        const submittedAt = istToIso(e.user_subtime);
        if (!e.slug || !submittedAt) continue;
        out.push({
          platform: 'gfg',
          platformSubmissionId: pid,
          platformProblemId: e.slug,
          verdict: 'OK',
          language: e.lang || null,
          submittedAt,
          runtimeMs: null, memoryKb: null,
          problem: {
            platform: 'gfg', platformProblemId: e.slug, name: e.pname || e.slug,
            rating: null, tags: [difficulty.toLowerCase()],
            url: `https://www.geeksforgeeks.org/problems/${e.slug}/1`,
          },
        });
      }
    }
    out.sort((a, b) => (a.submittedAt < b.submittedAt ? 1 : -1));
    return out.slice(0, max);
  },

  /** Per-day submission counts for every year since the account was created (heatmap). */
  async fetchDailyActivity({ handle }: AuthCredential, opts?: { recentYears?: number }): Promise<ActivityDay[]> {
    const info = await fetchProfileInfo(handle);
    const thisYear = new Date().getUTCFullYear();
    let createdYear = Number(info?.created_date?.slice(0, 4)) || thisYear - 10;
    // Past years are immutable — routine syncs only re-pull the most recent N years.
    if (opts?.recentYears) createdYear = Math.max(createdYear, thisYear - opts.recentYears + 1);
    const byDate = new Map<string, number>();
    for (let year = createdYear; year <= thisYear; year++) {
      const result = await postSubmissionsApi<Record<string, number>>(
        { handle, requestType: 'getYearwiseUserSubmissions', year: String(year), month: '' },
      );
      for (const [date, n] of Object.entries(result ?? {})) {
        if (/^\d{4}-\d\d-\d\d$/.test(date) && Number(n) > 0) byDate.set(date, Number(n));
      }
      await sleep(250); // polite pacing
    }
    return [...byDate].map(([date, count]) => ({ date, count }));
  },

  /** Ground mentor hints: accepts a GfG problem URL, slug, or plain problem name. */
  async fetchProblemMeta(problemId: string): Promise<ProblemMeta | null> {
    const slugId = await resolveGfgSlug(problemId);
    if (!slugId) return null;
    const meta = await fetchGfgProblemDetail(slugId);
    // Slug-shaped input might actually be a name typo — fall back to search once.
    if (!meta && /^[a-z0-9]+(-[a-z0-9]+)+$/.test(problemId.trim())) {
      const searched = await resolveGfgSlug(problemId.replace(/-/g, ' '));
      return searched && searched !== slugId ? fetchGfgProblemDetail(searched) : null;
    }
    return meta;
  },

  async fetchRatingHistory(): Promise<RatingPoint[]> {
    return [];
  },
  async fetchUpcomingContests(): Promise<UpcomingContest[]> {
    return [];
  },
};
