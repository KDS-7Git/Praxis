import type {
  ActivityDay, AuthCredential, CanonicalSubmission, PlatformAdapter, ProblemMeta, Profile, RatingPoint, UpcomingContest,
} from './adapter.js';

const ENDPOINT = 'https://leetcode.com/graphql';

async function gql<T>(query: string, variables: Record<string, unknown>): Promise<T | null> {
  try {
    const res = await fetch(ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Mozilla/5.0 (Praxis)',
        Referer: 'https://leetcode.com',
      },
      body: JSON.stringify({ query, variables }),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { data?: T; errors?: unknown };
    return body.data ?? null;
  } catch {
    return null;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const LC_VERDICT: Record<string, string> = {
  Accepted: 'OK', 'Wrong Answer': 'WRONG_ANSWER', 'Time Limit Exceeded': 'TLE',
  'Memory Limit Exceeded': 'MLE', 'Runtime Error': 'RTE', 'Compile Error': 'CE',
  'Output Limit Exceeded': 'OLE',
};
const parseMs = (s?: string) => { const m = /([\d.]+)\s*ms/.exec(s ?? ''); return m ? Math.round(Number(m[1])) : null; };
const parseKb = (s?: string) => { const m = /([\d.]+)\s*(k|m|g)?b/i.exec(s ?? ''); if (!m) return null; const u = (m[2] ?? '').toLowerCase(); const mult = u === 'm' ? 1024 : u === 'g' ? 1024 * 1024 : u === 'k' ? 1 : 1 / 1024; return Math.round(Number(m[1]) * mult); };

/** Build the Cookie + csrf headers from a stored token (raw session value or full cookie string). */
function cookieHeaders(token: string): Record<string, string> {
  const cookie = token.includes('=') ? token : `LEETCODE_SESSION=${token}`;
  const csrf = /csrftoken=([^;]+)/.exec(cookie)?.[1] ?? '';
  return {
    Cookie: cookie,
    Referer: 'https://leetcode.com/',
    'User-Agent': 'Mozilla/5.0 (Praxis)',
    ...(csrf ? { 'x-csrftoken': csrf } : {}),
  };
}

interface LcDump {
  id: number; title: string; title_slug: string; status_display: string;
  lang: string; timestamp: number; runtime: string; memory: string; code: string;
}

/** Page the authenticated submissions dump — full history with source code. Rate-limit-safe. */
async function fetchAuthedSubmissions(token: string, max: number): Promise<CanonicalSubmission[]> {
  const headers = cookieHeaders(token);
  const out: CanonicalSubmission[] = [];
  let offset = 0;
  for (let page = 0; page < 500 && out.length < max; page++) {
    let dump: LcDump[] = [], hasNext = false;
    try {
      const res = await fetch(`https://leetcode.com/api/submissions/?offset=${offset}&limit=20`, { headers });
      if (res.status === 403 || res.status === 401) break; // bad/expired cookie
      if (!res.ok) { await sleep(1500); continue; }
      const body = (await res.json()) as { submissions_dump?: LcDump[]; has_next?: boolean };
      dump = body.submissions_dump ?? [];
      hasNext = Boolean(body.has_next);
    } catch { await sleep(1500); continue; }
    if (!dump.length) break;
    for (const s of dump) {
      out.push({
        platform: 'leetcode',
        platformSubmissionId: String(s.id),
        platformProblemId: s.title_slug,
        verdict: LC_VERDICT[s.status_display] ?? s.status_display,
        language: s.lang ?? null,
        submittedAt: new Date(Number(s.timestamp) * 1000).toISOString(),
        runtimeMs: parseMs(s.runtime),
        memoryKb: parseKb(s.memory),
        code: s.code ?? null,
        problem: {
          platform: 'leetcode', platformProblemId: s.title_slug, name: s.title,
          rating: null, tags: [], url: `https://leetcode.com/problems/${s.title_slug}/`,
        },
      });
    }
    offset += 20;
    if (!hasNext) break;
    await sleep(700); // polite pacing to avoid rate limits
  }
  return out.slice(0, max);
}

/** Strip HTML to readable plain text (problem statements come as HTML). */
function htmlToText(html: string): string {
  return html
    .replace(/<(sup)>/g, '^').replace(/<\/sup>/g, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/** Resolve loose user input (slug, URL, question number, or title) to a titleSlug. */
async function resolveTitleSlug(input: string): Promise<string | null> {
  const s = input.trim();
  const urlMatch = /leetcode\.(?:com|cn)\/problems\/([^/?#]+)/.exec(s);
  if (urlMatch) return urlMatch[1];
  if (/^[a-z0-9]+(-[a-z0-9]+)*$/.test(s) && !/^\d+$/.test(s)) return s; // already a slug
  // A question number ("239") or free-text title — search the problemset.
  const data = await gql<{
    questionList: { data: { questionFrontendId: string; titleSlug: string; title: string }[] } | null;
  }>(
    `query($f:QuestionListFilterInput){
      questionList(categorySlug:"", limit:5, skip:0, filters:$f){
        data{ questionFrontendId titleSlug title }
      }
    }`,
    { f: { searchKeywords: s } },
  );
  const list = data?.questionList?.data ?? [];
  if (!list.length) return null;
  if (/^\d+$/.test(s)) return list.find((q) => q.questionFrontendId === s)?.titleSlug ?? list[0].titleSlug;
  return (
    list.find((q) => q.title.toLowerCase() === s.toLowerCase())?.titleSlug ?? list[0].titleSlug
  );
}

/**
 * LeetCode: with just a handle we get profile + solved counts + contest ratings + the most
 * recent accepted submissions. With a Tier-3 session cookie we page the full submission
 * history INCLUDING source code (used by the AI mentor). See docs/INTEGRATIONS.md.
 */
export const leetcodeAdapter: PlatformAdapter = {
  id: 'leetcode',

  async fetchProfile({ handle }: AuthCredential): Promise<Profile> {
    // submitStatsGlobal.acSubmissionNum is public (no cookie) and reports the TRUE
    // all-time solved count — the ["All"] entry. We need this because the public
    // submission list caps at ~20, so counting stored rows alone badly undercounts.
    const data = await gql<{
      matchedUser: {
        profile: { realName: string | null; userAvatar: string | null };
        submitStatsGlobal: { acSubmissionNum: { difficulty: string; count: number }[] } | null;
      } | null;
      userContestRanking: { rating: number } | null;
    }>(
      `query($u:String!){
        matchedUser(username:$u){
          profile{ realName userAvatar }
          submitStatsGlobal{ acSubmissionNum{ difficulty count } }
        }
        userContestRanking(username:$u){ rating }
      }`,
      { u: handle },
    );
    const rating = data?.userContestRanking?.rating != null ? Math.round(data.userContestRanking.rating) : null;
    const acNums = data?.matchedUser?.submitStatsGlobal?.acSubmissionNum ?? [];
    const solvedCount = acNums.find((a) => a.difficulty === 'All')?.count ?? null;
    return {
      handle,
      displayName: data?.matchedUser?.profile?.realName ?? null,
      rating,
      maxRating: rating,
      rank: null,
      avatar: data?.matchedUser?.profile?.userAvatar ?? null,
      solvedCount,
    };
  },

  async fetchSubmissions(cred: AuthCredential, max = 20): Promise<CanonicalSubmission[]> {
    // Tier-3: with a session cookie we page the authenticated dump — FULL history + code.
    if (cred.token) return fetchAuthedSubmissions(cred.token, max);
    // Public fallback: the ~20 most recent submissions (all verdicts, no code).
    // LeetCode caps this list server-side; the full-history heatmap comes from
    // fetchDailyActivity (userCalendar) instead.
    const limit = Math.min(max, 20);
    const data = await gql<{
      recentSubmissionList: {
        id: string; title: string; titleSlug: string; timestamp: string; statusDisplay: string; lang: string;
      }[] | null;
    }>(
      `query($u:String!,$n:Int!){
        recentSubmissionList(username:$u, limit:$n){ id title titleSlug timestamp statusDisplay lang }
      }`,
      { u: cred.handle, n: limit },
    );
    let list = data?.recentSubmissionList ?? [];
    if (!list.length) {
      // Some accounts hide non-AC submissions — fall back to accepted-only.
      const ac = await gql<{
        recentAcSubmissionList: { id: string; title: string; titleSlug: string; timestamp: string }[] | null;
      }>(
        `query($u:String!,$n:Int!){
          recentAcSubmissionList(username:$u, limit:$n){ id title titleSlug timestamp }
        }`,
        { u: cred.handle, n: limit },
      );
      list = (ac?.recentAcSubmissionList ?? []).map((s) => ({ ...s, statusDisplay: 'Accepted', lang: '' }));
    }
    return list.map((s) => ({
      platform: 'leetcode',
      platformSubmissionId: String(s.id),
      platformProblemId: s.titleSlug,
      verdict: LC_VERDICT[s.statusDisplay] ?? s.statusDisplay ?? 'OK',
      language: s.lang || null,
      submittedAt: new Date(Number(s.timestamp) * 1000).toISOString(),
      runtimeMs: null, memoryKb: null,
      problem: {
        platform: 'leetcode', platformProblemId: s.titleSlug, name: s.title,
        rating: null, tags: [], url: `https://leetcode.com/problems/${s.titleSlug}/`,
      },
    }));
  },

  /**
   * Full per-day submission counts, cookie-free: userCalendar exposes every active
   * year, and each year's submissionCalendar maps epoch-day → count. This is what
   * keeps the heatmap complete even though the public submission list caps at ~20.
   */
  async fetchDailyActivity({ handle }: AuthCredential, opts?: { recentYears?: number }): Promise<ActivityDay[]> {
    const meta = await gql<{ matchedUser: { userCalendar: { activeYears: number[] } } | null }>(
      `query($u:String!){ matchedUser(username:$u){ userCalendar{ activeYears } } }`,
      { u: handle },
    );
    let years = meta?.matchedUser?.userCalendar?.activeYears ?? [];
    // Past years are immutable — routine syncs only re-pull the most recent N (huge speedup).
    if (opts?.recentYears && years.length > opts.recentYears) years = years.slice(-opts.recentYears);
    const byDate = new Map<string, number>();
    for (const year of years) {
      const data = await gql<{ matchedUser: { userCalendar: { submissionCalendar: string } } | null }>(
        `query($u:String!,$y:Int){ matchedUser(username:$u){ userCalendar(year:$y){ submissionCalendar } } }`,
        { u: handle, y: year },
      );
      const raw = data?.matchedUser?.userCalendar?.submissionCalendar;
      if (!raw) continue;
      try {
        for (const [ts, n] of Object.entries(JSON.parse(raw) as Record<string, number>)) {
          const iso = new Date(Number(ts) * 1000).toISOString().slice(0, 10);
          byDate.set(iso, Math.max(byDate.get(iso) ?? 0, Number(n)));
        }
      } catch { /* skip malformed year */ }
      await sleep(300); // polite pacing
    }
    return [...byDate].map(([date, count]) => ({ date, count }));
  },

  /** Real problem metadata (topic tags + statement) so mentor hints never guess. */
  async fetchProblemMeta(problemId: string): Promise<ProblemMeta | null> {
    const slug = await resolveTitleSlug(problemId);
    if (!slug) return null;
    const data = await gql<{
      question: {
        questionFrontendId: string; title: string; titleSlug: string; difficulty: string;
        topicTags: { name: string }[] | null; content: string | null;
      } | null;
    }>(
      `query($s:String!){
        question(titleSlug:$s){ questionFrontendId title titleSlug difficulty topicTags{ name } content }
      }`,
      { s: slug },
    );
    const q = data?.question;
    if (!q) return null;
    return {
      problem: {
        platform: 'leetcode',
        platformProblemId: q.titleSlug,
        name: `${q.questionFrontendId}. ${q.title}`,
        rating: null,
        tags: (q.topicTags ?? []).map((t) => t.name),
        url: `https://leetcode.com/problems/${q.titleSlug}/`,
      },
      difficulty: q.difficulty ?? null,
      statement: q.content ? htmlToText(q.content).slice(0, 1600) : null,
    };
  },

  async fetchRatingHistory({ handle }: AuthCredential): Promise<RatingPoint[]> {
    const data = await gql<{
      userContestRankingHistory: {
        attended: boolean; rating: number; ranking: number;
        contest: { title: string; startTime: number };
      }[] | null;
    }>(
      `query($u:String!){
        userContestRankingHistory(username:$u){
          attended rating ranking contest{ title startTime }
        }
      }`,
      { u: handle },
    );
    const attended = (data?.userContestRankingHistory ?? []).filter((x) => x.attended);
    let prev: number | null = null;
    return attended.map((x) => {
      const newRating = Math.round(x.rating);
      const delta = prev == null ? null : newRating - prev;
      prev = newRating;
      return {
        contestId: x.contest.title.replace(/\s+/g, '-').toLowerCase(),
        contestName: x.contest.title,
        newRating,
        delta,
        rank: x.ranking,
        occurredAt: new Date(x.contest.startTime * 1000).toISOString(),
      };
    });
  },

  async fetchUpcomingContests(): Promise<UpcomingContest[]> {
    const data = await gql<{
      upcomingContests: { title: string; titleSlug: string; startTime: number; duration: number }[] | null;
    }>(`query{ upcomingContests{ title titleSlug startTime duration } }`, {});
    const list = data?.upcomingContests ?? [];
    return list.map((c) => ({
      platform: 'leetcode',
      contestId: c.titleSlug,
      name: c.title,
      url: `https://leetcode.com/contest/${c.titleSlug}`,
      startsAt: new Date(c.startTime * 1000).toISOString(),
      durationMin: Math.round(c.duration / 60),
      phase: 'BEFORE',
    }));
  },
};
