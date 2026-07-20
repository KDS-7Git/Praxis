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
  /**
   * Platform difficulty BUCKET ("easy"/"medium"/"hard"/"basic") for platforms that publish one
   * instead of a numeric rating. It is deliberately NOT a member of `tags`: `tags` is the
   * topic-tag vocabulary that feeds mastery/coverage, and writing difficulty labels there made
   * "medium" and "easy" read as the user's strongest *skills*.
   */
  difficulty?: string | null;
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

/**
 * One resumable pass over a platform's submission history.
 *
 * `fetchSubmissions(cred, max)` could only ever say "here are N rows" — it could not say
 * whether N was the whole history, a per-run budget, or a silent stop on an expired cookie.
 * That ambiguity is exactly what made "393 solved / 300 submissions" unexplainable. A page
 * result carries the reason it stopped, so the caller can persist a cursor and the UI can
 * explain the gap instead of showing three unreconciled numbers.
 */
export interface SubmissionPage {
  submissions: CanonicalSubmission[];
  /** Where the NEXT run should resume. 0 once `complete` — the next pass starts fresh at the top. */
  nextOffset: number;
  /** True only when the platform itself said there is nothing older left. */
  complete: boolean;
  /** Non-null when paging stopped on an auth/transport failure rather than reaching the end.
   *  Recorded against the account so a dead cookie surfaces as an error, not a short result. */
  error: string | null;
}

export interface PagedFetchOpts {
  /** Per-run budget (keeps a foreground sync responsive). NOT a permanent ceiling — the
   *  cursor means the next run continues from where this one stopped. */
  max?: number;
  /** Resume point from the stored cursor. */
  startOffset?: number;
  /** Incremental mode: stop once consecutive pages add nothing we don't already hold. */
  stopOnKnown?: boolean;
  /** Lets the fetcher tell "already stored" from "new" without a DB round-trip per row. */
  isKnown?: (platformSubmissionId: string) => boolean;
  /** Per-page progress logging. */
  log?: (msg: string) => void;
}

/** How much of the history a platform will actually serve at a given auth tier. */
export interface FetchLimit {
  /** Rows the platform will expose, or null when it will serve the full history. */
  fetchable: number | null;
  /** Short human sentence explaining the cap, or null when there is nothing to explain. */
  capReason: string | null;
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
  /**
   * Optional: resumable, self-describing paging over the submission history. Preferred over
   * `fetchSubmissions` by the sync when present — it reports whether it reached the end of
   * history and why it stopped, which `fetchSubmissions` cannot.
   */
  fetchSubmissionsPaged?(cred: AuthCredential, opts?: PagedFetchOpts): Promise<SubmissionPage>;
  /**
   * Optional: what this platform will actually expose at `authTier`. Drives the `fetchable`
   * and `capReason` fields on /api/platforms/progress so a gap between the platform's own
   * solved count and our stored rows is explained rather than left as a mystery.
   */
  submissionFetchLimit?(authTier: number, solvedCount: number | null): FetchLimit;
}
