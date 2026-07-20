import type {
  ActivityDay, AuthCredential, CanonicalSubmission, PlatformAdapter, ProblemMeta, Profile, RatingPoint, SubmissionRef, UpcomingContest,
} from './adapter.js';

/**
 * GeeksforGeeks has no official public API, but the profile page's own backing
 * endpoints are public and cookie-free:
 *   - authapi.geeksforgeeks.org/api-get/user-profile-info/  → profile (score, solved, created)
 *   - practiceapi.geeksforgeeks.org/api/v1/user/problems/submissions/ (POST)
 *       {handle, year:'', month:''}                          → full solved list w/ timestamps
 *       {handle, requestType:'getYearwiseUserSubmissions', year} → per-day counts (heatmap)
 * With an OPTIONAL login (email+password, stored as JSON {u,p}) it also pulls richer per-problem
 * detail — WRONG attempts + test-cases-passed — via the authenticated submissions/user endpoint.
 * (GfG does not expose stored submission SOURCE CODE to anyone, even logged in — verified.)
 * This adapter degrades gracefully: any failure yields an empty-but-valid result.
 */
const UA = { 'User-Agent': 'Mozilla/5.0 (Praxis)' };
const BROWSER_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const PROFILE_API = 'https://authapi.geeksforgeeks.org/api-get/user-profile-info/';
const SUBMISSIONS_API = 'https://practiceapi.geeksforgeeks.org/api/v1/user/problems/submissions/';
const SIGNIN_API = 'https://authapi.geeksforgeeks.org/api-post/sign-in/';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ── Optional login (server-side, no browser) ─────────────────────────────────
/** A cached authenticated session (the Cookie header) keyed by login, with the JWT's expiry. */
const sessionCache = new Map<string, { cookie: string; exp: number }>();

/** Parse the stored credential — JSON {u,p} (from the two-field UI) or "email:password". */
function parseLogin(token: string): { u: string; p: string } | null {
  try { const o = JSON.parse(token); if (o && o.u && o.p) return { u: String(o.u), p: String(o.p) }; } catch { /* not json */ }
  const i = token.indexOf(':');
  return i > 0 ? { u: token.slice(0, i), p: token.slice(i + 1) } : null;
}

/** Decode a JWT's `exp` (seconds) without verifying — just to time the session cache. */
function jwtExp(gfguserName: string): number {
  try {
    const jwt = decodeURIComponent(gfguserName).split('/').pop() ?? '';
    const payload = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64').toString('utf8'));
    return typeof payload.exp === 'number' ? payload.exp * 1000 : 0;
  } catch { return 0; }
}

/**
 * Log in to GfG server-side (multipart to api-post/sign-in) and return a Cookie header string.
 * Sessions are cached until the JWT expires so we don't re-auth on every sync.
 */
async function gfgLogin(token: string): Promise<string | null> {
  const creds = parseLogin(token);
  if (!creds) return null;
  const cached = sessionCache.get(token);
  if (cached && cached.exp - Date.now() > 60_000) return cached.cookie;
  try {
    const fd = new FormData();
    fd.append('reqType', 'Login'); fd.append('user', creds.u); fd.append('server_type', 'web');
    fd.append('g-recaptcha-response', ''); fd.append('pass', creds.p); fd.append('rem', 'on');
    fd.append('to', 'https://www.geeksforgeeks.org/');
    const res = await fetch(SIGNIN_API, {
      method: 'POST', body: fd,
      headers: { 'User-Agent': BROWSER_UA, Origin: 'https://www.geeksforgeeks.org', Referer: 'https://www.geeksforgeeks.org/' },
    });
    const body = (await res.json().catch(() => null)) as { status?: boolean } | null;
    if (!res.ok || body?.status !== true) return null;
    const setCookies = (res.headers as any).getSetCookie?.() ?? [];
    const wanted = ['gfguserName', 'gfg_e', 'gfg_p', 'gfg_ugy'];
    const pairs: string[] = [];
    let exp = Date.now() + 3600_000;
    for (const sc of setCookies as string[]) {
      const kv = sc.split(';')[0];
      const name = kv.split('=')[0];
      if (wanted.includes(name)) pairs.push(kv);
      if (name === 'gfguserName') exp = jwtExp(kv.slice('gfguserName='.length)) || exp;
    }
    if (!pairs.length) return null;
    const cookie = pairs.join('; ');
    sessionCache.set(token, { cookie, exp });
    return cookie;
  } catch { return null; }
}

/**
 * Validate GfG login credentials by attempting a server-side sign-in. Used at connect time so a
 * wrong email/password is rejected immediately instead of silently storing bad creds.
 */
export async function validateGfgLogin(token: string): Promise<boolean> {
  return (await gfgLogin(token)) != null;
}

const USER_SUBS_API = (slug: string) => `https://practiceapi.geeksforgeeks.org/api/latest/problems/${slug}/submissions/user/`;
const SUBMISSION_CODE_API = (id: string) => `https://practiceapi.geeksforgeeks.org/api/latest/problems/submissions/${id}/`;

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
   * An optional login (cred.token) is validated + its session warmed here; the actual source
   * code is then filled lazily by the code backfill via fetchSubmissionCode.
   */
  async fetchSubmissions(cred: AuthCredential, max = 3000): Promise<CanonicalSubmission[]> {
    if (cred.token) await gfgLogin(cred.token).catch(() => null); // validate + warm session cache
    const result = await postSubmissionsApi<Record<string, Record<string, GfgSolvedEntry>>>(
      { handle: cred.handle, year: '', month: '' },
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
            // Difficulty goes in its own column — NEVER into `tags`. `tags` is the topic
            // vocabulary mastery/coverage unnest, so a "medium" here became a top skill.
            // Leaving tags empty also lets enrichProblemTags backfill the REAL topic_tags
            // from fetchGfgProblemDetail, which these ~400 solves never contributed before.
            rating: null, tags: [], difficulty: difficulty.toLowerCase(),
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

  /**
   * Submission source code (requires the optional login). GfG's "My Submissions → View" resolves
   * to two authenticated calls: submissions/user/{slug} gives the accepted submission's uuid, then
   * problems/submissions/{uuid}/ returns its `user_code`. ref.problemId is the GfG slug.
   */
  async fetchSubmissionCode(cred: AuthCredential, ref: SubmissionRef): Promise<string | null> {
    if (!cred.token) return null; // login is required for submission code
    const cookie = await gfgLogin(cred.token);
    if (!cookie) return null;
    try {
      const listRes = await fetch(USER_SUBS_API(ref.problemId), { headers: { ...UA, Cookie: cookie } });
      if (!listRes.ok) return null;
      const list = (await listRes.json()) as { results?: { submissions?: { submission_id: string; exec_status: string }[] } };
      const subs = list.results?.submissions ?? [];
      const uuid = (subs.find((s) => s.exec_status === '1') ?? subs[0])?.submission_id;
      if (!uuid) return null;
      const codeRes = await fetch(SUBMISSION_CODE_API(uuid), { headers: { ...UA, Cookie: cookie } });
      if (!codeRes.ok) return null;
      const detail = (await codeRes.json()) as { user_code?: string; code?: string };
      const code = detail.user_code || detail.code || null;
      return code && code.trim() ? code : null;
    } catch { return null; }
  },

  async fetchRatingHistory(): Promise<RatingPoint[]> {
    return [];
  },
  async fetchUpcomingContests(): Promise<UpcomingContest[]> {
    return [];
  },
};
