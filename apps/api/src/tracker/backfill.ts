import { query } from '../db.js';
import { upsert, D } from '../dialect.js';
import { config } from '../config.js';
import { syncPlatformAccount, updateMastery } from './sync.js';

interface AccountRow {
  id: number; user_id: number; platform: string; handle: string;
  auth_tier: number; encrypted_credential: Buffer | null;
}

let running = false;

export interface BackfillStatus {
  /** Last time a pass finished, ISO. */
  at: string;
  /** How many accounts got a deep pass. */
  accounts: number;
  /** Fatal error that aborted the pass, or null. */
  error: string | null;
}

/** Last outcome of the deep pass, in memory for the current process. */
let lastStatus: BackfillStatus | null = null;

/**
 * Persist the outcome so a DEAD background job is visible instead of invisible. Every call
 * site used to `.catch(() => {})`, so the query below failing on Postgres with
 * `operator does not exist: boolean = integer` (booleans compared to 0/1) meant the deep
 * pass had never run once — silently, for every account, on every 15-minute tick.
 */
async function recordStatus(s: BackfillStatus, log: (m: string) => void): Promise<void> {
  lastStatus = s;
  if (s.error) log(`FAILED: ${s.error}`);
  await query(
    `insert into app_settings (k, v) values ('job:backfill', $1)
     ${upsert('k', 'v=excluded.v, updated_at=now()', 'v=values(v), updated_at=now()')}`,
    [JSON.stringify(s)],
  ).catch(() => { /* app_settings may not exist pre-migrate */ });
}

/** Last deep-pass outcome — in-memory if this process ran one, else the persisted record. */
export async function getBackfillStatus(): Promise<BackfillStatus | null> {
  if (lastStatus) return lastStatus;
  try {
    const r = await query<{ v: unknown }>(`select v from app_settings where k='job:backfill'`);
    if (!r.rows.length) return null;
    const v = r.rows[0].v;
    return (typeof v === 'string' ? JSON.parse(v) : v) as BackfillStatus;
  } catch { return null; }
}

/**
 * Background deep backfill: fetches a platform account's FULL submission history
 * (one account at a time, adapters pace their own requests) so we never hit rate
 * limits. Resumable — each account is marked backfill_done when complete, and a new
 * credential (e.g. a session cookie) resets the flag to re-pull with full access.
 */
export async function runBackfill(log: (m: string) => void = () => {}): Promise<void> {
  if (!config.backfillEnabled || running) return;
  running = true;
  // Every eligible account gets exactly ONE deep pass per invocation. An account whose
  // history is still incomplete stays eligible for the NEXT scheduled tick, where it resumes
  // from its stored cursor — that is what lets a long history converge across runs instead
  // of being abandoned at the first `max`. Tracking what we've already handled here is what
  // keeps "still incomplete" from becoming a tight loop.
  const handled = new Set<number>();
  let fatal: string | null = null;
  try {
    for (;;) {
      const skip = handled.size ? `and id not in (${[...handled].join(',')})` : '';
      // backfill_done / submissions_fetch_done are BOOLEAN columns. Comparing them to the
      // integers 0/1 is a hard error on Postgres (`operator does not exist: boolean =
      // integer`) — use the dialect's literals so this works on pg and mysql alike.
      const res = await query<AccountRow>(
        `select id, user_id, platform, handle, auth_tier, encrypted_credential
           from platform_accounts
          where (backfill_done=${D.false} or submissions_fetch_done=${D.false}) ${skip}
          order by id limit 1`);
      if (!res.rows.length) break;
      const acc = res.rows[0];
      handled.add(acc.id);
      try {
        const summary = await syncPlatformAccount(acc.user_id, acc, config.deepSyncMax);
        await updateMastery(acc.user_id);
        log(`backfilled ${acc.platform}/${acc.handle}: ${summary.submissions} submissions`
          + (summary.fetchComplete === false ? ` (incomplete — resumes at offset ${summary.nextOffset} next run)` : '')
          + (summary.error ? ` [${summary.error}]` : ''));
      } catch (e) {
        log(`backfill ${acc.platform}/${acc.handle} failed: ${e}`);
      }
      // Mark the deep pass as attempted regardless (a persistently failing account must not
      // block the queue). Real completion is tracked separately by submissions_fetch_done,
      // which syncPlatformAccount sets only when the platform confirms the end of history.
      await query(`update platform_accounts set backfill_done=${D.true} where id=$1`, [acc.id])
        .catch((e) => log(`could not mark ${acc.platform}/${acc.handle} backfilled: ${e}`));
    }
  } catch (e) {
    // Anything that escapes here kills the whole pass for every account. Surface it.
    fatal = String((e as Error)?.message ?? e);
  } finally {
    running = false;
    await recordStatus({ at: new Date().toISOString(), accounts: handled.size, error: fatal }, log);
  }
}

/** Force a re-backfill of a user's accounts (e.g. after adding a session cookie). */
export async function resetBackfill(userId: number, platform?: string): Promise<void> {
  if (platform) await query(`update platform_accounts set backfill_done=${D.false} where user_id=$1 and platform=$2`, [userId, platform]);
  else await query(`update platform_accounts set backfill_done=${D.false} where user_id=$1`, [userId]);
}
