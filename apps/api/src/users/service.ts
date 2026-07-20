import { query } from '../db.js';
import { upsert, D } from '../dialect.js';
import { config } from '../config.js';
import { encryptSecret } from '../crypto.js';
import { supportedPlatforms } from '../integrations/registry.js';

export interface PlatformAccount {
  id: number;
  platform: string;
  handle: string;
  authTier: number;
  displayName: string | null;
  rating: number | null;
  maxRating: number | null;
  rank: string | null;
  avatar: string | null;
  solvedCount: number | null;
  status: string;
  lastSyncedAt: string | null;
}

/** Create the single demo user (single-user mode) and connect configured platforms. */
export async function ensureDemoUser(): Promise<number> {
  const existing = await query<{ id: number }>(`select id from users where is_demo = ${D.true} limit 1`);
  let id: number;
  if (existing.rows.length) {
    id = existing.rows[0].id;
  } else {
    const res = await query<{ id: number }>(
      `insert into users (display_name, is_demo) values ('Me', ${D.true}) returning id`,
    );
    id = res.rows[0].id;
  }
  for (const spec of config.demoPlatforms) {
    const [platform, handle] = spec.split(':');
    if (platform && handle && supportedPlatforms.includes(platform)) {
      const cookie = config.cookies[platform];
      await connectPlatform(id, platform, handle, cookie ? 3 : 1, cookie || undefined).catch(() => {});
    }
  }
  return id;
}

export async function connectPlatform(
  userId: number,
  platform: string,
  handle: string,
  authTier = 1,
  credentialPlaintext?: string,
): Promise<void> {
  if (!supportedPlatforms.includes(platform)) throw new Error(`Unsupported platform: ${platform}`);
  const cred = credentialPlaintext ? encryptSecret(credentialPlaintext) : null;
  await query(
    `insert into platform_accounts (user_id, platform, handle, auth_tier, encrypted_credential)
     values ($1,$2,$3,$4,$5)
     ${upsert('user_id, platform',
       'handle=excluded.handle, auth_tier=excluded.auth_tier, encrypted_credential=coalesce(excluded.encrypted_credential, platform_accounts.encrypted_credential)',
       'handle=values(handle), auth_tier=values(auth_tier), encrypted_credential=coalesce(values(encrypted_credential), encrypted_credential)')}`,
    [userId, platform, handle, authTier, cred],
  );
  // A new/changed connection should re-pull full history (esp. after adding a cookie, which
  // unlocks far more than the previous tier could see). Reset the paging cursor and the
  // completion flag too, or the next sync would resume mid-history under the OLD assumptions
  // and never re-walk the part it previously couldn't reach.
  // backfill_done / submissions_fetch_done are BOOLEAN — assigning the integers 0/1 is a hard
  // error on Postgres, and the swallowed catch made this reset a silent no-op: pasting a
  // session cookie appeared to work but never actually re-pulled anything. Never swallow it
  // again; a reset that failed must be visible to the caller.
  await query(
    `update platform_accounts set backfill_done=${D.false}, submissions_cursor=0,
       submissions_fetch_done=${D.false}, last_fetch_error=null
     where user_id=$1 and platform=$2`,
    [userId, platform]);
}

export async function disconnectPlatform(userId: number, platform: string): Promise<void> {
  await query('delete from platform_accounts where user_id=$1 and platform=$2', [userId, platform]);
}

export async function listPlatforms(userId: number): Promise<PlatformAccount[]> {
  const res = await query(
    `select id, platform, handle, auth_tier, display_name, rating, max_rating, place, avatar,
            solved_count, status, last_synced_at
       from platform_accounts where user_id=$1 order by platform`,
    [userId],
  );
  return res.rows.map((r) => ({
    id: r.id,
    platform: r.platform,
    handle: r.handle,
    authTier: r.auth_tier,
    displayName: r.display_name,
    rating: r.rating,
    maxRating: r.max_rating,
    rank: r.place,
    avatar: r.avatar,
    solvedCount: r.solved_count ?? null,
    status: r.status,
    lastSyncedAt: r.last_synced_at ? new Date(r.last_synced_at).toISOString() : null,
  }));
}
