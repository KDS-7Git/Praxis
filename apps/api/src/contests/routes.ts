import type { FastifyInstance } from 'fastify';
import { requireUser } from '../http.js';
import { getUpcomingContests } from './service.js';

export async function contestRoutes(app: FastifyInstance) {
  app.get('/api/contests', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    const q = req.query as any;
    const limit = Math.min(200, Math.max(1, Number(q?.limit ?? 40)));
    const contests = await getUpcomingContests(limit, q?.platform);
    const platforms = await getUpcomingContests(300);
    const counts: Record<string, number> = {};
    for (const c of platforms) counts[c.platform] = (counts[c.platform] ?? 0) + 1;
    return { contests, platforms: counts };
  });
}
