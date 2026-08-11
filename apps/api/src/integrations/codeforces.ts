import type {
  AuthCredential,
  CanonicalSubmission,
  PlatformAdapter,
  Profile,
  RatingPoint,
  SubmissionRef,
  UpcomingContest,
} from './adapter.js';

const BASE = 'https://codeforces.com/api';

/** The CF credential is JSON {cookie, ua} (cookie + the browser UA that minted cf_clearance),
 *  or a bare cookie string for backward-compat. */
function parseCfToken(token: string): { cookie: string; ua?: string } {
  try { const o = JSON.parse(token); if (o && typeof o.cookie === 'string') return { cookie: o.cookie, ua: o.ua }; } catch { /* not json */ }
  return { cookie: token };
}

/** Map Codeforces verdicts to short canonical codes. */
const VERDICT_MAP: Record<string, string> = {
  OK: 'OK',
  WRONG_ANSWER: 'WRONG_ANSWER',
  TIME_LIMIT_EXCEEDED: 'TLE',
  MEMORY_LIMIT_EXCEEDED: 'MLE',
  RUNTIME_ERROR: 'RTE',
  COMPILATION_ERROR: 'CE',
  IDLENESS_LIMIT_EXCEEDED: 'ILE',
  PRESENTATION_ERROR: 'PE',
  SKIPPED: 'SKIPPED',
  TESTING: 'TESTING',
  PARTIAL: 'PARTIAL',
  CHALLENGED: 'CHALLENGED',
};

interface CfEnvelope<T> {
  status: 'OK' | 'FAILED';
  result?: T;
  comment?: string;
}

async function cfGet<T>(path: string): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(`${BASE}${path}`, {
        headers: { 'User-Agent': 'Praxis/0.1 (self-hosted dashboard)' },
      });
      if (res.status === 429) {
        await sleep(2000 * (attempt + 1));
        continue;
      }
      const body = (await res.json()) as CfEnvelope<T>;
      if (body.status !== 'OK' || body.result === undefined) {
        throw new Error(`Codeforces API: ${body.comment ?? 'unknown error'}`);
      }
      return body.result;
    } catch (err) {
      lastErr = err;
      await sleep(1500 * (attempt + 1));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('Codeforces request failed');
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function problemKey(contestId: number | undefined, index: string): string {
  return `${contestId ?? 'X'}${index}`;
}

function problemUrl(contestId: number | undefined, index: string): string | null {
  if (contestId === undefined) return null;
  return `https://codeforces.com/contest/${contestId}/problem/${index}`;
}

interface CfUserInfo {
  handle: string;
  firstName?: string;
  lastName?: string;
  rating?: number;
  maxRating?: number;
  rank?: string;
  titlePhoto?: string;
}

interface CfSubmission {
  id: number;
  contestId?: number;
  creationTimeSeconds: number;
  problem: { contestId?: number; index: string; name: string; rating?: number; tags: string[] };
  programmingLanguage: string;
  verdict?: string;
  timeConsumedMillis?: number;
  memoryConsumedBytes?: number;
}

interface CfRatingChange {
  contestId: number;
  contestName: string;
  rank: number;
  ratingUpdateTimeSeconds: number;
  oldRating: number;
  newRating: number;
}

interface CfContest {
  id: number;
  name: string;
  phase: string; // BEFORE | CODING | FINISHED | ...
  startTimeSeconds?: number;
  durationSeconds?: number;
}

export const codeforcesAdapter: PlatformAdapter = {
  id: 'codeforces',

  async fetchProfile({ handle }: AuthCredential): Promise<Profile> {
    const [info] = await cfGet<CfUserInfo[]>(`/user.info?handles=${encodeURIComponent(handle)}`);
    const name = [info.firstName, info.lastName].filter(Boolean).join(' ') || null;
    return {
      handle: info.handle,
      displayName: name,
      rating: info.rating ?? null,
      maxRating: info.maxRating ?? null,
      rank: info.rank ?? null,
      avatar: info.titlePhoto ?? null,
    };
  },

  /**
   * Codeforces returns the NEWEST `count` submissions from `from`, and never paginates on our
   * behalf — so a single request with `count=max` is a hard truncation, not a page. A quick sync
   * asking for 500 therefore capped the stored history at exactly 500 rows for anyone with more,
   * and the number looked deliberate rather than like a bug.
   *
   * Page through instead: keep pulling until CF returns a short page (the end of history) or we
   * reach `max`. `max <= 0` means "everything".
   */
  async fetchSubmissions({ handle }: AuthCredential, max = 5000): Promise<CanonicalSubmission[]> {
    const PAGE = 1000;          // CF serves large pages happily; fewer round-trips than 100s.
    const raw: CfSubmission[] = [];
    for (let from = 1; ; from += PAGE) {
      const want = max > 0 ? Math.min(PAGE, max - raw.length) : PAGE;
      if (want <= 0) break;
      const page = await cfGet<CfSubmission[]>(
        `/user.status?handle=${encodeURIComponent(handle)}&from=${from}&count=${want}`,
      );
      raw.push(...page);
      // A short page is CF saying there is nothing after it — the only reliable end-of-history
      // signal this endpoint gives.
      if (page.length < want) break;
    }
    return raw.map((s) => {
      const key = problemKey(s.problem.contestId ?? s.contestId, s.problem.index);
      return {
        platform: 'codeforces',
        platformSubmissionId: String(s.id),
        platformProblemId: key,
        verdict: s.verdict ? (VERDICT_MAP[s.verdict] ?? s.verdict) : null,
        language: s.programmingLanguage ?? null,
        submittedAt: new Date(s.creationTimeSeconds * 1000).toISOString(),
        runtimeMs: s.timeConsumedMillis ?? null,
        memoryKb: s.memoryConsumedBytes != null ? Math.round(s.memoryConsumedBytes / 1024) : null,
        problem: {
          platform: 'codeforces',
          platformProblemId: key,
          name: s.problem.name ?? null,
          rating: s.problem.rating ?? null,
          tags: s.problem.tags ?? [],
          url: problemUrl(s.problem.contestId ?? s.contestId, s.problem.index),
        },
      } satisfies CanonicalSubmission;
    });
  },

  /**
   * Source code is NOT in the CF API — it lives only on the HTML site, behind Cloudflare's
   * managed challenge. cf_clearance is bound to the browser's TLS fingerprint + UA, so a plain
   * Node fetch is rejected (403) even WITH a valid cookie. We therefore drive a real headless
   * Chromium (matching Chrome's TLS) with the user's pasted cf_clearance + JSESSIONID injected
   * and their exact User-Agent — that passes Cloudflare and authenticates. Verified end-to-end.
   */
  async fetchSubmissionCode(cred: AuthCredential, ref: SubmissionRef): Promise<string | null> {
    if (!cred.token) return null; // no cookie → Cloudflare blocks us; nothing to do
    const contestId = ref.url?.match(/contest\/(\d+)/)?.[1] ?? ref.problemId.match(/^(\d+)/)?.[1];
    if (!contestId || !ref.submissionId) return null;
    const { cookie, ua } = parseCfToken(cred.token);
    const { fetchPageText, cookiesForDomain } = await import('./browser.js');
    return fetchPageText(
      `https://codeforces.com/contest/${contestId}/submission/${ref.submissionId}`,
      '#program-source-text',
      { cookies: cookiesForDomain(cookie, '.codeforces.com'), userAgent: ua },
    );
  },

  async fetchRatingHistory({ handle }: AuthCredential): Promise<RatingPoint[]> {
    const changes = await cfGet<CfRatingChange[]>(
      `/user.rating?handle=${encodeURIComponent(handle)}`,
    );
    return changes.map((c) => ({
      contestId: String(c.contestId),
      contestName: c.contestName,
      newRating: c.newRating,
      delta: c.newRating - c.oldRating,
      rank: c.rank,
      occurredAt: new Date(c.ratingUpdateTimeSeconds * 1000).toISOString(),
    }));
  },

  async fetchUpcomingContests(): Promise<UpcomingContest[]> {
    const contests = await cfGet<CfContest[]>(`/contest.list?gym=false`);
    return contests
      .filter((c) => c.phase === 'BEFORE')
      .map((c) => ({
        platform: 'codeforces',
        contestId: String(c.id),
        name: c.name,
        url: `https://codeforces.com/contests/${c.id}`,
        startsAt: c.startTimeSeconds ? new Date(c.startTimeSeconds * 1000).toISOString() : '',
        durationMin: c.durationSeconds ? Math.round(c.durationSeconds / 60) : null,
        phase: c.phase,
      }))
      .filter((c) => c.startsAt)
      .sort((a, b) => a.startsAt.localeCompare(b.startsAt));
  },
};
