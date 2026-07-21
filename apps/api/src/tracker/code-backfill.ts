import { query } from '../db.js';
import { D } from '../dialect.js';
import { decryptSecret } from '../crypto.js';
import { getAdapter, supportedPlatforms } from '../integrations/registry.js';
import { progress } from './progress.js';
import type { AuthCredential } from '../integrations/adapter.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Row {
  user_id: number; platform: string; sid: string; pid: string;
  url: string | null; cred: Buffer | null; handle: string;
}

/** How many accepted submissions still lack source code (for platforms that can fetch it). */
export async function codeBackfillPending(): Promise<number> {
  const platforms = supportedPlatforms.filter((p) => typeof getAdapter(p).fetchSubmissionCode === 'function');
  if (!platforms.length) return 0;
  const res = await query<{ n: number }>(
    `select count(*) as n
       from submissions s
       join platform_accounts a on a.user_id=s.user_id and a.platform=s.platform
      where s.verdict='OK' and s.code is null
        and s.platform in (${platforms.map((_, i) => '$' + (i + 1)).join(',')})
        and (s.platform not in ('codeforces','gfg','leetcode') or a.auth_tier >= 3)`,
    platforms);
  return Number(res.rows[0]?.n ?? 0);
}

/**
 * Backfill submission SOURCE CODE for accepted submissions that arrived without it. AtCoder
 * source is public (cookie-free); Codeforces needs the account's pasted cf_clearance+JSESSIONID
 * cookie (so only tier-3 CF accounts are attempted). Paced, resumable (code IS NULL is the
 * cursor), and it aborts a platform after repeated failures so a stale CF cookie can't burn the
 * whole batch. Random ordering so persistently-failing rows don't block fetchable ones forever.
 */
export async function backfillSubmissionCode(max = 20, log: (s: string) => void = () => {}): Promise<number> {
  const platforms = supportedPlatforms.filter((p) => typeof getAdapter(p).fetchSubmissionCode === 'function');
  if (!platforms.length) return 0;
  const res = await query<Row>(
    `select s.user_id, s.platform, s.platform_submission_id as sid, s.platform_problem_id as pid,
            p.url as url, a.encrypted_credential as cred, a.handle
       from submissions s
       join platform_accounts a on a.user_id=s.user_id and a.platform=s.platform
       left join problems p on p.platform=s.platform and p.platform_problem_id=s.platform_problem_id
      where s.verdict='OK' and s.code is null
        and s.platform in (${platforms.map((_, i) => '$' + (i + 1)).join(',')})
        and (s.platform not in ('codeforces','gfg','leetcode') or a.auth_tier >= 3)
      order by ${D.rand} limit ${Math.max(1, Math.floor(max))}`,
    platforms);
  if (!res.rows.length) return 0;
  progress.setCodeBackfill(true);
  let filled = 0;
  const fails: Record<string, number> = {}; // per-platform consecutive-failure breaker
  try {
  for (const r of res.rows) {
    if ((fails[r.platform] ?? 0) >= 5) continue; // provider/cookie looks dead this run — skip it
    const adapter = getAdapter(r.platform);
    if (!adapter.fetchSubmissionCode) continue;
    const cred: AuthCredential = { handle: r.handle };
    if (r.cred) { try { cred.token = decryptSecret(r.cred); } catch { /* ignore */ } }
    let code: string | null = null;
    try { code = await adapter.fetchSubmissionCode(cred, { submissionId: r.sid, problemId: r.pid, url: r.url }); }
    catch { code = null; }
    if (code) {
      await query('update submissions set code=$1 where user_id=$2 and platform=$3 and platform_submission_id=$4',
        [code, r.user_id, r.platform, r.sid]).catch(() => {});
      filled++;
      fails[r.platform] = 0;
    } else {
      fails[r.platform] = (fails[r.platform] ?? 0) + 1;
    }
    await sleep(400); // polite pacing (page scraping)
  }
  } finally { progress.setCodeBackfill(false); }
  const skipped = Object.entries(fails).filter(([, n]) => n >= 5).map(([p]) => p);
  log(`submission code backfill: ${filled}/${res.rows.length} filled${skipped.length ? ` (skipped ${skipped.join(',')} — auth/provider issue)` : ''}`);
  return filled;
}
