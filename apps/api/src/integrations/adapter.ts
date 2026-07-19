/**
 * The one interface every platform speaks. The tracker is written against this,
 * so adding LeetCode/AtCoder/GFG later is a new file — nothing else changes.
 * See docs/INTEGRATIONS.md.
 */

export interface Profile {
  handle: string;
  displayName: string | null;
  rating: number | null;
  maxRating: number | null;
  rank: string | null;
  avatar: string | null;
  // All-time solved count when the platform reports it directly (cookie-free on
  // LeetCode via submitStatsGlobal). Authoritative — used to backstop the count
  // derived from stored submission rows, which may be capped. Optional: adapters
  // that don't expose a solved total simply omit it.
  solvedCount?: number | null;
}

export interface CanonicalProblem {
  platform: string;
  platformProblemId: string; // e.g. "1934A"
  name: string | null;
  rating: number | null;
  tags: string[];
  url: string | null;
}

export interface CanonicalSubmission {
  platform: string;
  platformSubmissionId: string;
  platformProblemId: string | null;
  verdict: string | null; // normalized: OK | WRONG_ANSWER | TLE | ...
  language: string | null;
  submittedAt: string; // ISO 8601
  runtimeMs: number | null;
  memoryKb: number | null;
  code?: string | null; // source code, when the platform/credential exposes it (for the AI mentor)
  problem: CanonicalProblem | null; // denormalized so sync can upsert the problem too
}

export interface RatingPoint {
  contestId: string;
  contestName: string | null;
  newRating: number;
  delta: number | null;
  rank: number | null;
  occurredAt: string; // ISO
}

export interface UpcomingContest {
  platform: string;
  contestId: string;
  name: string;
  url: string | null;
  startsAt: string; // ISO
  durationMin: number | null;
  phase: string; // BEFORE | CODING | FINISHED
}

export interface AuthCredential {
  handle: string;
  // tier 2-4 secret (session token / api key), decrypted in-memory only when present.
  token?: string;
}

/**
 * One day of platform activity from a public calendar API (e.g. LeetCode's
 * userCalendar, GfG's yearwise submissions). Covers the FULL account history even
 * when per-submission APIs are capped, so heatmaps/streaks stay complete cookie-free.
 */
export interface ActivityDay {
  date: string; // YYYY-MM-DD
  count: number; // submissions that day
}

/** Rich problem metadata for grounding AI-mentor hints in the real problem. */
export interface ProblemMeta {
  problem: CanonicalProblem;
  difficulty: string | null; // e.g. "Hard" (platforms without numeric ratings)
  statement: string | null; // plain-text excerpt of the problem statement
}

/** Enough to locate one stored submission for an on-demand source-code fetch. */
export interface SubmissionRef {
  submissionId: string;      // platform_submission_id
  problemId: string;         // platform_problem_id (CF "1696B", AtCoder "agc004_a")
  url: string | null;        // the problem's stored url (contest id can be parsed from it)
}

export interface PlatformAdapter {
  readonly id: string;
  fetchProfile(cred: AuthCredential): Promise<Profile>;
  fetchSubmissions(cred: AuthCredential, max?: number): Promise<CanonicalSubmission[]>;
  fetchRatingHistory(cred: AuthCredential): Promise<RatingPoint[]>;
  fetchUpcomingContests(): Promise<UpcomingContest[]>;
  /** Optional: full per-day submission counts (drives the heatmap without cookies). */
  fetchDailyActivity?(cred: AuthCredential, opts?: { recentYears?: number }): Promise<ActivityDay[]>;
  /** Optional: look up one problem by id/slug/url/number (grounds mentor hints). */
  fetchProblemMeta?(problemId: string): Promise<ProblemMeta | null>;
  /**
   * Optional: fetch ONE submission's source code (for the AI mentor). Some platforms serve
   * this publicly (AtCoder), some only with the user's session cookie (Codeforces), and some
   * not at all (GfG). Returns null when unavailable. Backfilled lazily, off the sync path.
   */
  fetchSubmissionCode?(cred: AuthCredential, ref: SubmissionRef): Promise<string | null>;
}
