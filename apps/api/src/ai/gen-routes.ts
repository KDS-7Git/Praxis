import type { FastifyInstance } from 'fastify';
import { requireUser, rateLimited } from '../http.js';
import { enqueueJob, getJob, listJobs, type GenSpec } from './generation.js';
import { semanticSearch } from './embeddings.js';
import { getProvider } from './provider.js';

const KINDS = ['content', 'quiz', 'resources', 'resource_text', 'practice', 'code_exercise', 'lab', 'diagram'];

export async function generationRoutes(app: FastifyInstance) {
  // Kick off a generation job (async — poll the returned jobId).
  app.post('/api/generate', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    if (rateLimited(req, reply, 'generate', 12, 60000)) return;
    // Gate on the EFFECTIVE provider (settings override then env) so a runtime switch to a real
    // provider enables generation without a restart.
    if (getProvider().id === 'heuristic') return reply.code(400).send({ error: 'Generation needs a real AI provider. Set it in Settings, or AI_PROVIDER=ollama/anthropic.' });
    const b = (req.body ?? {}) as GenSpec;
    if (!KINDS.includes(b.kind)) return reply.code(400).send({ error: `kind must be one of ${KINDS.join(', ')}` });
    const jobId = await enqueueJob(uid, b);
    return { jobId, status: 'queued' };
  });

  app.get('/api/generate/jobs', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    return { jobs: await listJobs(uid, 30) };
  });

  app.get('/api/generate/jobs/:id', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    const job = await getJob(Number((req.params as any).id), uid);
    return job ?? reply.code(404).send({ error: 'job not found' });
  });

  // Semantic search across problems/lessons/labs/resources (pgvector + nomic embeddings).
  app.get('/api/search', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    const q = String((req.query as any)?.q ?? '').trim();
    const type = (req.query as any)?.type as string | undefined;
    if (!q) return { results: [] };
    return { results: await semanticSearch(q, { sourceType: type, limit: 12 }) };
  });
}
