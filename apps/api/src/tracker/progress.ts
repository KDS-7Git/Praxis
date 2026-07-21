import { query } from '../db.js';
import { getAdapter, supportedPlatforms } from '../integrations/registry.js';

/**
 * Lightweight in-memory registry of what's currently running, so the Settings page can show a
 * live "fetching…" state + progress bars per platform. State is process-local (fine for the
 * all-in-one profile); it resets on restart, which is harmless — the counts below are the truth.
 */
const syncing = new Set<string>();      // `${userId}:${platform}` mid-sync
let codeBackfilling = false;            // the submission-code backfill batch is running

export const progress = {
  markSync(userId: number, platform: string) { syncing.add(`${userId}:${platform}`); },
  clearSync(userId: number, platform: string) { syncing.delete(`${userId}:${platform}`); },
  isSyncing(userId: number, platform: string) { return syncing.has(`${userId}:${platform}`); },
  setCodeBackfill(on: boolean) { codeBackfilling = on; },
  isCodeBackfilling() { return codeBackfilling; },
};

export interface PlatformProgress {
  platform: string;
  stored: number;        // submission rows stored
  accepted: number;      // accepted (verdict OK) rows
  target: number | null; // platform-reported solved total, when known
  codeCapable: boolean;  // can we fetch source for this platform/account?
  codeFilled: number;    // accepted rows that now carry source code
  codeTarget: number;    // accepted rows that are code-capable (denominator for the code bar)
  backfillDone: boolean; // deep history fully pulled
  syncing: boolean;      // a sync or (relevant) code backfill is running now
  status: string;        // 'ok' | 'error'
  lastSyncedAt: string | null;

  // ── Reconciliation fields ────────────────────────────────────────────────────
  // The UI used to render "393 solved · 300 submissions" with a "183" code bar beside it and
  // no way to explain any of the three: they measure DIFFERENT things and the gaps between
  // them are expected, not corruption. These name each quantity and explain the gap.
  /** Authoritative all-time solved, straight from the platform's own stats API. Alias of `target`. */
  solvedCount: number | null;
  /** How many submission ROWS we hold. Alias of `stored`. A submission is not a solve — one
   *  problem can take many attempts, so this is unrelated to solvedCount by design. */
  storedSubmissions: number;
  /** DISTINCT accepted problems we hold. This is the number directly comparable to
   *  solvedCount — the shortfall is history we have not fetched, not problems you didn't solve. */
  storedSolved: number;
  /** How many submissions the platform will actually serve at the current auth tier
   *  (~20 for cookie-free LeetCode). null = it will serve the full history. */
  fetchable: number | null;
  /** One human sentence explaining any gap between the numbers, or null when they reconcile. */
  capReason: string | null;
  /** The platform confirmed there is nothing older left to fetch. */
  fetchComplete: boolean;
  /** Why the last fetch stopped short (expired cookie, Cloudflare 403, rate limit). */
  lastError: string | null;
}

/** Per-platform fetch progress for one user (submission + code-fetch completion). */
export async function getPlatformProgress(userId: number): Promise<PlatformProgress[]> {
  const accts = await query<{ platform: string; auth_tier: number; solved_count: number | null; backfill_done: number; status: string; last_synced_at: any; submissions_fetch_done: unknown; last_fetch_error: string | null }>(
    `select platform, auth_tier, solved_count, backfill_done, status, last_synced_at,
            submissions_fetch_done, last_fetch_error
       from platform_accounts where user_id=$1 order by platform`, [userId]);
  const counts = await query<{ platform: string; n_rows: number; n_accepted: number; n_code: number; n_solved: number }>(
    `select platform, count(*) as n_rows,
            sum(case when verdict='OK' then 1 else 0 end) as n_accepted,
            sum(case when verdict='OK' and code is not null then 1 else 0 end) as n_code,
            count(distinct case when verdict='OK' then platform_problem_id end) as n_solved
       from submissions where user_id=$1 group by platform`, [userId]);
  const byPlat = new Map(counts.rows.map((r) => [r.platform, r]));
  return accts.rows.map((a) => {
    const c = byPlat.get(a.platform);
    const stored = Number(c?.n_rows ?? 0), accepted = Number(c?.n_accepted ?? 0), codeFilled = Number(c?.n_code ?? 0);
    const storedSolved = Number(c?.n_solved ?? 0);
    const solvedCount = a.solved_count != null ? Number(a.solved_count) : null;
    // Which accounts can carry source code: AtCoder (public), Codeforces (pasted cookie, via the
    // code-backfill browser), GfG (login, via authenticated API), LeetCode (session cookie, inline).
    const codeCapable =
      a.platform === 'atcoder' ? true
      : (a.platform === 'codeforces' || a.platform === 'gfg' || a.platform === 'leetcode') ? a.auth_tier >= 3
      : false;
    // Filled by the async code-backfill when the adapter exposes fetchSubmissionCode. LeetCode's
    // GraphQL submissionList history carries no code, so its accepted rows are backfilled too.
    const adapter = getAdapter(a.platform);
    const viaBackfill = codeCapable && typeof adapter.fetchSubmissionCode === 'function';

    // What the platform will actually hand over at this tier, and why that may be less than
    // the solved count. Adapters that don't declare a limit are treated as unbounded.
    const limit = adapter.submissionFetchLimit?.(a.auth_tier, solvedCount) ?? { fetchable: null, capReason: null };
    const pagedCapable = typeof adapter.fetchSubmissionsPaged === 'function';
    const fetchComplete = Boolean(Number(a.submissions_fetch_done ?? 0));
    const lastError = a.last_fetch_error ?? null;

    // Report the most useful single explanation, most actionable first.
    let capReason: string | null = null;
    if (lastError) {
      capReason = lastError;
    } else if (limit.capReason) {
      capReason = limit.capReason;
    } else if (pagedCapable && !fetchComplete) {
      capReason = `Still pulling history — ${stored} submissions (${storedSolved} distinct solved) fetched so far`
        + `${solvedCount != null ? ` of ${solvedCount} solved reported by the platform` : ''}. `
        + 'Each sync resumes where the last one stopped.';
    } else if (solvedCount != null && storedSolved < solvedCount) {
      // History is complete yet still short: normal when solves predate the account's
      // submission history, or were made on a regional site (leetcode.cn) we can't read.
      capReason = `We hold ${storedSolved} distinct solved problems; the platform reports ${solvedCount} all-time. `
        + 'The remainder is outside the submission history it exposes.';
    }

    return {
      platform: a.platform,
      stored, accepted,
      target: solvedCount,
      codeCapable,
      codeFilled,
      codeTarget: codeCapable ? accepted : 0,
      // "deep history fully pulled" — for paged adapters that means the platform actually
      // confirmed the end. backfill_done alone only means a deep pass was ATTEMPTED, which
      // is how a truncated 300-row fetch came to display "✓ history complete".
      backfillDone: pagedCapable ? (!!a.backfill_done && fetchComplete) : !!a.backfill_done,
      syncing: progress.isSyncing(userId, a.platform) || (codeBackfilling && viaBackfill && codeFilled < accepted),
      status: a.status,
      lastSyncedAt: a.last_synced_at ? new Date(a.last_synced_at).toISOString() : null,
      solvedCount,
      storedSubmissions: stored,
      storedSolved,
      fetchable: limit.fetchable,
      capReason,
      fetchComplete,
      lastError,
    };
  });
}

export const CODE_PLATFORMS = supportedPlatforms.filter((p) => typeof getAdapter(p).fetchSubmissionCode === 'function');
