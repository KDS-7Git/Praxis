import cron from 'node-cron';
import { query } from './db.js';
import { config } from './config.js';
import { syncUser, refreshContests } from './tracker/sync.js';
import { dispatchDueReminders, scheduleRemindersForUpcoming } from './notify/reminders.js';
import { reapExpiredLabs } from './cyber/orchestrator.js';
import { backfillEmbeddings } from './ai/embeddings.js';
import { kickWorker } from './ai/generation.js';
import { runBackfill } from './tracker/backfill.js';

/**
 * In-process scheduler for the all-in-one / light-worker profile. Production splits
 * this into BullMQ repeatable jobs on a worker process (see docs/ARCHITECTURE.md);
 * the job bodies (syncUser, refreshContests, reminders) are identical either way.
 */
export function startScheduler(log: (msg: string) => void) {
  if (!config.schedulerEnabled) { log('scheduler disabled'); return; }

  const everyN = Math.max(1, config.syncEveryMin);
  // Sync every N minutes.
  cron.schedule(`*/${everyN} * * * *`, async () => {
    const users = await query<{ id: number }>('select id from users');
    for (const u of users.rows) {
      try { await syncUser(u.id, config.syncCount); } catch (e) { log(`sync user ${u.id} failed: ${e}`); }
    }
    log(`scheduled sync complete for ${users.rows.length} user(s)`);
  });

  // Refresh contests + (re)schedule reminders hourly.
  cron.schedule('7 * * * *', async () => {
    const n = await refreshContests();
    await scheduleRemindersForUpcoming();
    log(`contest refresh: ${n} contests, reminders scheduled`);
  });

  // Deliver any due reminders every minute.
  cron.schedule('* * * * *', async () => {
    const sent = await dispatchDueReminders();
    if (sent > 0) log(`dispatched ${sent} reminder(s)`);
  });

  // Tear down expired lab instances every 5 minutes.
  cron.schedule('*/5 * * * *', async () => {
    const n = await reapExpiredLabs().catch(() => 0);
    if (n > 0) log(`reaped ${n} expired lab(s)`);
  });

  // Backfill embeddings (semantic search) + drain any pending generation jobs, every 10m.
  cron.schedule('*/10 * * * *', async () => {
    kickWorker();
    const r = await backfillEmbeddings(40).catch(() => ({ embedded: 0 }));
    if (r.embedded > 0) log(`embedded ${r.embedded} item(s)`);
  });

  // Deep submission backfill for any account not yet fully pulled, every 15m.
  cron.schedule('*/15 * * * *', () => { runBackfill((m) => log(m)).catch(() => {}); });

  log(`scheduler started (sync every ${everyN}m, contests hourly, reminders every 1m)`);
}
