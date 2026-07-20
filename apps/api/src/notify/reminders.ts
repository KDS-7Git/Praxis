import { query } from '../db.js';
import { upsertNothing, D } from '../dialect.js';
import { deliver, type Channel } from './channels.js';

interface UserSettings {
  notify?: { channels?: Channel[]; leadMinutes?: number[]; telegramChatId?: string; email?: string };
}

/**
 * For every user, ensure a reminder row exists for each upcoming contest at each
 * configured lead time. Idempotent (unique on user+contest+remind_at).
 */
export async function scheduleRemindersForUpcoming(): Promise<number> {
  const users = await query<{ id: number; settings: UserSettings; email: string | null }>(
    'select id, settings, email from users',
  );
  const contests = await query<{ platform: string; contest_id: string; starts_at: string }>(
    `select platform, contest_id, starts_at from contests
       where phase='BEFORE' and starts_at > now() and starts_at < ${D.intervalAhead(7, 'day')}`,
  );
  let created = 0;
  for (const u of users.rows) {
    const leads = u.settings?.notify?.leadMinutes ?? [60];
    const channels = u.settings?.notify?.channels ?? ['console'];
    for (const c of contests.rows) {
      for (const lead of leads) {
        const remindAt = new Date(new Date(c.starts_at).getTime() - lead * 60_000).toISOString();
        if (new Date(remindAt).getTime() < Date.now()) continue;
        const res = await query(
          `insert into contest_reminders (user_id, platform, contest_id, remind_at, channels)
           values ($1,$2,$3,$4,$5)
           ${upsertNothing('user_id, platform, contest_id, remind_at', 'sent')}`,
          [u.id, c.platform, c.contest_id, remindAt, channels],
        );
        created += res.rowCount ?? 0;
      }
    }
  }
  return created;
}

/** Send any reminders whose time has arrived. Returns the number delivered. */
export async function dispatchDueReminders(): Promise<number> {
  const due = await query<{
    id: number; user_id: number; platform: string; contest_id: string; channels: Channel[];
  }>(
    `select id, user_id, platform, contest_id, channels from contest_reminders
       where sent=${D.false} and remind_at <= now() limit 50`,
  );
  let sent = 0;
  for (const r of due.rows) {
    const contest = await query<{ name: string; url: string; starts_at: string }>(
      'select name, url, starts_at from contests where platform=$1 and contest_id=$2',
      [r.platform, r.contest_id],
    );
    const c = contest.rows[0];
    if (!c) { await markSent(r.id); continue; }
    const user = await query<{ settings: UserSettings; email: string | null }>(
      'select settings, email from users where id=$1', [r.user_id],
    );
    const s = user.rows[0]?.settings?.notify ?? {};
    const mins = Math.round((new Date(c.starts_at).getTime() - Date.now()) / 60000);
    await deliver(
      r.channels,
      // userId is what the `push` channel resolves registered devices against.
      { userId: r.user_id, telegramChatId: s.telegramChatId, email: s.email ?? user.rows[0]?.email ?? undefined },
      `Contest starting soon: ${c.name}`,
      `${r.platform} — starts in ~${mins} min. ${c.url ?? ''}`,
    );
    await markSent(r.id);
    sent++;
  }
  return sent;
}

async function markSent(id: number) {
  await query('update contest_reminders set sent=true where id=$1', [id]);
}
