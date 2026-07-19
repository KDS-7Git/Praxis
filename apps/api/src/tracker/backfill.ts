import { query } from '../db.js';
import { config } from '../config.js';
import { syncPlatformAccount, updateMastery } from './sync.js';

interface AccountRow {
  id: number; user_id: number; platform: string; handle: string;
  auth_tier: number; encrypted_credential: Buffer | null;
}

let running = false;

/**
 * Background deep backfill: fetches a platform account's FULL submission history
 * (one account at a time, adapters pace their own requests) so we never hit rate
 * limits. Resumable — each account is marked backfill_done when complete, and a new
 * credential (e.g. a session cookie) resets the flag to re-pull with full access.
 */
export async function runBackfill(log: (m: string) => void = () => {}): Promise<void> {
  if (!config.backfillEnabled || running) return;
  running = true;
  try {
    for (;;) {
      const res = await query<AccountRow>(
        `select id, user_id, platform, handle, auth_tier, encrypted_credential
           from platform_accounts where backfill_done=0 order by id limit 1`);
      if (!res.rows.length) break;
      const acc = res.rows[0];
      try {
        const summary = await syncPlatformAccount(acc.user_id, acc, config.deepSyncMax);
        await updateMastery(acc.user_id);
        log(`backfilled ${acc.platform}/${acc.handle}: ${summary.submissions} submissions`);
      } catch (e) {
        log(`backfill ${acc.platform}/${acc.handle} failed: ${e}`);
      }
      // Mark done regardless (avoid tight-loop on a persistently failing account;
      // the periodic full sync still refreshes recent data).
      await query('update platform_accounts set backfill_done=1 where id=$1', [acc.id]).catch(() => {});
    }
  } finally {
    running = false;
  }
}

/** Force a re-backfill of a user's accounts (e.g. after adding a session cookie). */
export async function resetBackfill(userId: number, platform?: string): Promise<void> {
  if (platform) await query('update platform_accounts set backfill_done=0 where user_id=$1 and platform=$2', [userId, platform]);
  else await query('update platform_accounts set backfill_done=0 where user_id=$1', [userId]);
}
