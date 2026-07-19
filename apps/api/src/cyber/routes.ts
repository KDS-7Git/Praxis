import type { FastifyInstance } from 'fastify';
import { requireUser } from '../http.js';
import { listLabs, getLabForClient, revealLabSolution, getCyberOverview } from './service.js';
import { getUpcomingContests } from '../contests/service.js';
import { startLab, stopLab, listInstances, submitFlag } from './orchestrator.js';

export async function cyberRoutes(app: FastifyInstance) {
  app.get('/api/labs', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    return { labs: await listLabs(uid), running: await listInstances(uid) };
  });

  // Dedicated cybersecurity dashboard: lab progress, cyber-platform ratings, CTF radar.
  app.get('/api/cyber/overview', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    const overview = await getCyberOverview(uid);
    const ctf = await getUpcomingContests(8, 'ctftime');
    return { ...overview, ctfEvents: ctf };
  });

  app.get('/api/labs/:slug', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    const lab = await getLabForClient(uid, (req.params as any).slug);
    return lab ?? reply.code(404).send({ error: 'lab not found' });
  });

  // Gated reveal: only returns a practice lab's walkthrough when explicitly asked.
  app.post('/api/labs/:slug/solution', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    const r = await revealLabSolution(uid, (req.params as any).slug);
    return r ?? reply.code(404).send({ error: 'lab not found' });
  });

  app.post('/api/labs/:slug/start', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    try {
      return await startLab(uid, (req.params as any).slug);
    } catch (e: any) {
      return reply.code(e.statusCode ?? 500).send({ error: e.message ?? 'failed to start lab' });
    }
  });

  app.post('/api/labs/instances/:id/stop', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    return stopLab(uid, Number((req.params as any).id));
  });

  app.post('/api/labs/:slug/flag', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    const flag = ((req.body ?? {}) as { flag?: string }).flag ?? '';
    return submitFlag(uid, (req.params as any).slug, flag);
  });
}
