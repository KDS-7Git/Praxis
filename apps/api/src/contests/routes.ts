import type { FastifyInstance } from 'fastify';
import { requireUser, rateLimited } from '../http.js';
import { getUpcomingContests, getContestCoach } from './service.js';
import {
  getContestAnalysisList, getContestAnalysis, analysisContestCount, CONTEST_ID_RE,
} from './analysis.js';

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

  // ── Per-contest performance analysis ───────────────────────────────────────
  // Recent rated contests with solved/attempted per contest. `limit` overrides the
  // configured `analysisContestCount` for one call.
  app.get('/api/contests/analysis', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    if (rateLimited(req, reply, 'contest-analysis', 60, 60000)) return;
    const raw = (req.query as any)?.limit;
    const n = Number(raw);
    const limit = raw == null || raw === '' || !Number.isFinite(n)
      ? await analysisContestCount()
      : Math.min(50, Math.max(1, Math.round(n)));
    return getContestAnalysisList(uid, limit);
  });

  // Deep dive on ONE contest: problems attempted, pacing, topics missed, historical context.
  app.get('/api/contests/analysis/:platform/:contestId', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    if (rateLimited(req, reply, 'contest-analysis-one', 60, 60000)) return;
    const p = req.params as { platform?: string; contestId?: string };
    const platform = String(p.platform ?? '').trim().toLowerCase();
    const contestId = String(p.contestId ?? '').trim();
    if (!/^[a-z0-9_-]{1,64}$/.test(platform) || !CONTEST_ID_RE.test(contestId)) {
      return reply.code(400).send({ error: 'Invalid platform or contestId.' });
    }
    const res = await getContestAnalysis(uid, platform, contestId);
    if (!res) {
      return reply.code(404).send({
        error: `No rated result stored for ${platform} contest ${contestId}. `
          + 'Only contests present in your rating history can be analysed.',
      });
    }
    return res;
  });
}
