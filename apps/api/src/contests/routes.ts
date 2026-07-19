import type { FastifyInstance } from 'fastify';
import { requireUser } from '../http.js';
import { getUpcomingContests, getContestCoach } from './service.js';

let refreshing: Promise<unknown> | null = null; // de-dupe concurrent on-demand refreshes

export async function contestRoutes(app: FastifyInstance) {
  app.get('/api/contests', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    const q = req.query as any;
    const limit = Math.min(200, Math.max(1, Number(q?.limit ?? 40)));
    let platforms = await getUpcomingContests(300);
    // Safety net: if the feed is empty (fresh boot, or every source failed last time),
    // refresh on demand so the page self-heals instead of showing nothing indefinitely.
    if (platforms.length === 0) {
      try {
        if (!refreshing) refreshing = import('../tracker/sync.js')
          .then(({ refreshContests }) => refreshContests()).finally(() => { refreshing = null; });
        await refreshing;
        platforms = await getUpcomingContests(300);
      } catch (e) { app.log.warn(`[contests] on-demand refresh failed: ${e}`); }
    }
    const contests = await getUpcomingContests(limit, q?.platform);
    const counts: Record<string, number> = {};
    for (const c of platforms) counts[c.platform] = (counts[c.platform] ?? 0) + 1;
    return { contests, platforms: counts };
  });

  // Timed-practice coach: recent participation + next contest + a virtual-round suggestion.
  app.get('/api/contests/coach', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    return getContestCoach(uid);
  });
}
