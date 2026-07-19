import type { FastifyInstance } from 'fastify';
import { requireUser } from '../http.js';
import { getPracticeSet, submitPractice, practiceCounts, getResources, resourceDomains } from './service.js';

export async function practiceRoutes(app: FastifyInstance) {
  app.get('/api/practice/counts', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    return { counts: await practiceCounts() };
  });
  app.get('/api/practice', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    const q = req.query as any;
    return { questions: await getPracticeSet({ domain: q.domain, difficulty: q.difficulty, n: q.n ? Number(q.n) : 10 }) };
  });
  app.post('/api/practice/submit', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    const answers = ((req.body ?? {}) as { answers?: any[] }).answers ?? [];
    return submitPractice(uid, answers);
  });

  app.get('/api/resources', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    const q = req.query as any;
    return { domains: await resourceDomains(), resources: await getResources({ domain: q.domain, topic: q.topic, level: q.level }) };
  });
}
