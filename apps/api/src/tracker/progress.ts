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
}

/** Per-platform fetch progress for one user (submission + code-fetch completion). */
export async function getPlatformProgress(userId: number): Promise<PlatformProgress[]> {
  const accts = await query<{ platform: string; auth_tier: number; solved_count: number | null; backfill_done: number; status: string; last_synced_at: any }>(
    `select platform, auth_tier, solved_count, backfill_done, status, last_synced_at
       from platform_accounts where user_id=$1 order by platform`, [userId]);
  const counts = await query<{ platform: string; n_rows: number; n_accepted: number; n_code: number }>(
    `select platform, count(*) as n_rows,
            sum(case when verdict='OK' then 1 else 0 end) as n_accepted,
            sum(case when verdict='OK' and code is not null then 1 else 0 end) as n_code
       from submissions where user_id=$1 group by platform`, [userId]);
  const byPlat = new Map(counts.rows.map((r) => [r.platform, r]));
  return accts.rows.map((a) => {
    const c = byPlat.get(a.platform);
    const stored = Number(c?.n_rows ?? 0), accepted = Number(c?.n_accepted ?? 0), codeFilled = Number(c?.n_code ?? 0);
    // Which accounts can carry source code: AtCoder (public), Codeforces (pasted cookie, via the
    // code-backfill browser), GfG (login, via authenticated API), LeetCode (session cookie, inline).
    const codeCapable =
      a.platform === 'atcoder' ? true
      : (a.platform === 'codeforces' || a.platform === 'gfg' || a.platform === 'leetcode') ? a.auth_tier >= 3
      : false;
    // Only AtCoder/Codeforces are filled by the async code-backfill; LeetCode comes with sync.
    const viaBackfill = codeCapable && typeof getAdapter(a.platform).fetchSubmissionCode === 'function';
    return {
      platform: a.platform,
      stored, accepted,
      target: a.solved_count != null ? Number(a.solved_count) : null,
      codeCapable,
      codeFilled,
      codeTarget: codeCapable ? accepted : 0,
      backfillDone: !!a.backfill_done,
      syncing: progress.isSyncing(userId, a.platform) || (codeBackfilling && viaBackfill && codeFilled < accepted),
      status: a.status,
      lastSyncedAt: a.last_synced_at ? new Date(a.last_synced_at).toISOString() : null,
    };
  });
}

export const CODE_PLATFORMS = supportedPlatforms.filter((p) => typeof getAdapter(p).fetchSubmissionCode === 'function');
