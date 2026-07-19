import type { FastifyInstance } from 'fastify';
import { requireUser } from '../http.js';
import { getOverview, getHeatmap, getRatingHistory, getTagBreakdown, getRecentSubmissions } from './queries.js';
import { syncUser } from './sync.js';
import { connectPlatform, disconnectPlatform, listPlatforms } from '../users/service.js';
import { supportedPlatforms, platformInfo } from '../integrations/registry.js';
import { config } from '../config.js';

export async function trackerRoutes(app: FastifyInstance) {
  app.get('/api/overview', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    const includeLabs = (req.query as any)?.includeLabs === '1' || (req.query as any)?.includeLabs === 'true';
    return getOverview(uid, includeLabs);
  });
  app.get('/api/heatmap', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    const q = req.query as any;
    const includeLabs = q.includeLabs === '1' || q.includeLabs === 'true';
    return getHeatmap(uid, {
      year: q.year ? Number(q.year) : undefined, days: q.days ? Number(q.days) : undefined,
      includeLabs, platform: q.platform ? String(q.platform) : undefined,
    });
  });
  app.get('/api/rating', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    return { series: await getRatingHistory(uid) };
  });
  app.get('/api/tags', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    return { tags: await getTagBreakdown(uid) };
  });
  app.get('/api/submissions', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    const limit = Number((req.query as any)?.limit ?? 15);
    return { submissions: await getRecentSubmissions(uid, limit) };
  });

  // ── Platform connections ──
  app.get('/api/platforms', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    return { supported: supportedPlatforms, info: platformInfo, connected: await listPlatforms(uid) };
  });

  // Per-platform fetch progress (submissions stored + code-fetch completion + running state).
  app.get('/api/platforms/progress', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    const { getPlatformProgress } = await import('./progress.js');
    return { platforms: await getPlatformProgress(uid) };
  });

  // Manually kick a submission-code backfill pass (AtCoder + cookie'd Codeforces), in the background.
  app.post('/api/platforms/code-backfill', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    import('./code-backfill.js').then(({ backfillSubmissionCode }) => backfillSubmissionCode(60)).catch(() => {});
    return { ok: true };
  });
  app.post('/api/platforms', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    const b = (req.body ?? {}) as { platform?: string; handle?: string; authTier?: number; token?: string };
    if (!b.platform || !b.handle) return reply.code(400).send({ error: 'platform and handle are required' });
    if (!supportedPlatforms.includes(b.platform)) return reply.code(400).send({ error: 'unsupported platform' });
    // GfG login credentials are validated up-front so a wrong email/password is rejected now,
    // not silently stored (GfG uses email+password, not a session cookie).
    if (b.platform === 'gfg' && b.token) {
      const { validateGfgLogin } = await import('../integrations/gfg.js');
      if (!(await validateGfgLogin(b.token))) {
        return reply.code(400).send({ error: 'GeeksforGeeks login failed — check the email and password.' });
      }
    }
    await connectPlatform(uid, b.platform, b.handle, b.authTier ?? 1, b.token);
    return { ok: true };
  });
  app.delete('/api/platforms/:platform', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    await disconnectPlatform(uid, (req.params as any).platform);
    return { ok: true };
  });

  // ── Sync ──
  app.post('/api/sync', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    const b = (req.body ?? {}) as { max?: number };
    const summaries = await syncUser(uid, b.max ?? config.syncCount);
    return { summaries };
  });
}
