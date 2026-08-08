import type { FastifyInstance } from 'fastify';
import { requireUser } from '../http.js';
import { getPracticeSet, submitPractice, practiceCounts, getResources, resourceDomains } from './service.js';
import { enqueueJob } from '../ai/generation.js';
import { getProvider } from '../ai/provider.js';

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
  // Add TikZ figures to a text resource, the same way a lesson can gain them. Queued,
  // because planning + drawing + a LaTeX compile per figure runs tens of seconds.
  app.post('/api/resources/:id/diagram', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    if (getProvider().id === 'heuristic') return reply.code(400).send({ error: 'Diagrams need a real AI provider (Ollama/Claude).' });
    const count = Number((req.body as any)?.count);
    const jobId = await enqueueJob(uid, {
      kind: 'diagram', target: 'resource', targetId: Number((req.params as any).id),
      figures: Number.isFinite(count) ? count : 2,
    });
    return { jobId, status: 'queued' };
  });
}
