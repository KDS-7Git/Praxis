/** One-shot sync from the terminal: `npm run sync`. Useful for cron / testing. */
import { config } from './config.js';
import { migrate, waitForDb } from './db.js';
import { ensureDemoUser } from './users/service.js';
import { syncUser } from './tracker/sync.js';

async function main() {
  await waitForDb();
  await migrate();
  const userId = await ensureDemoUser();
  console.log(`Syncing demo user's platforms (max ${config.syncCount})…`);
  const summaries = await syncUser(userId, config.syncCount);
  console.log(JSON.stringify(summaries, null, 2));
}

main().then(() => process.exit(0)).catch((err) => { console.error(err); process.exit(1); });
