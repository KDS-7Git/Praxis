import type { FastifyInstance } from 'fastify';
import { requireUser } from '../http.js';
import { providerStatus } from './provider.js';
import { getLearnerProfile, generateHint, followUpHint, getMentorHistory, saveMentorExchange, deleteMentorExchange, getSuggestions, getRevisions, reviewRevision } from './mentor.js';
import { getCoverage } from './topics.js';
import { getDailyPlan } from './plan.js';
import { getRoadmap, getPostmortem } from './roadmap.js';
import { startInterview, interviewTurn, evaluateInterview } from './interview.js';

export async function aiRoutes(app: FastifyInstance) {
  app.get('/api/ai/status', async () => providerStatus());

  // Canonical DSA/CP topic coverage: strong / learning / weak / never-touched.
  app.get('/api/coverage', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    return getCoverage(uid);
  });

  // Cross-platform pattern transfer: same-topic unsolved problems on another platform.
  app.get('/api/coverage/transfer', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    const { getPatternTransfer } = await import('./transfer.js');
    return getPatternTransfer(uid);
  });

  // Today's plan: focus topic + problems to solve + revisions due + reading + a drill.
  app.get('/api/plan', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    return getDailyPlan(uid);
  });

  // Roadmap hierarchy: this month + active week + today's derived focus (all visible).
  app.get('/api/roadmap', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    const force = (req.query as any)?.regenerate === '1';
    return getRoadmap(uid, { force });
  });
  app.post('/api/roadmap/regenerate', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    return getRoadmap(uid, { force: true });
  });
  // Post-mortem of the latest rated contest, feeding suggested focus back into the roadmap.
  app.get('/api/roadmap/postmortem', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    return getPostmortem(uid);
  });

  // Interview mode (stateless; client holds the transcript).
  app.post('/api/interview/start', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    const b = (req.body ?? {}) as { platform?: string; mode?: 'code' | 'whiteboard' | 'auto' };
    const mode = ['code', 'whiteboard', 'auto'].includes(b.mode as string) ? b.mode! : 'auto';
    return startInterview(uid, String(b.platform || 'codeforces'), mode);
  });
  app.post('/api/interview/turn', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    const b = (req.body ?? {}) as { problem?: any; transcript?: any[]; message?: string; wantHint?: boolean; code?: string };
    if (!b.message) return reply.code(400).send({ error: 'message is required' });
    return interviewTurn({ problem: b.problem ?? {}, transcript: Array.isArray(b.transcript) ? b.transcript : [], message: b.message, wantHint: !!b.wantHint, code: b.code });
  });
  app.post('/api/interview/evaluate', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    const b = (req.body ?? {}) as { problem?: any; transcript?: any[]; code?: string; hintCount?: number; submit?: { passed: number; total: number } | null };
    return evaluateInterview({ problem: b.problem ?? {}, transcript: Array.isArray(b.transcript) ? b.transcript : [], code: b.code, hintCount: Number(b.hintCount) || 0, submit: b.submit || null });
  });

  app.get('/api/mentor/profile', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    return getLearnerProfile(uid);
  });

  app.post('/api/mentor/hint', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    const b = (req.body ?? {}) as { platform?: string; problemId?: string; custom?: string; code?: string; level?: number };
    if (!b.custom && (!b.platform || !b.problemId)) return reply.code(400).send({ error: 'platform+problemId or a custom question are required' });
    return generateHint(uid, { platform: b.platform ?? 'custom', problemId: b.problemId, custom: b.custom, code: b.code, level: b.level ?? 0 });
  });

  app.get('/api/mentor/history', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    const limit = Math.max(1, Math.min(200, Number((req.query as any)?.limit ?? 40)));
    return { history: await getMentorHistory(uid, limit) };
  });

  // Follow-up question within an ongoing hint conversation (same problem grounding).
  app.post('/api/mentor/followup', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    const b = (req.body ?? {}) as { platform?: string; problemId?: string; custom?: string; question?: string; level?: number; transcript?: any[] };
    if (!b.question || (!b.custom && (!b.platform || !b.problemId))) return reply.code(400).send({ error: 'question plus platform+problemId (or custom) are required' });
    return followUpHint(uid, { platform: b.platform ?? 'custom', problemId: b.problemId, custom: b.custom, question: b.question, level: b.level, transcript: Array.isArray(b.transcript) ? b.transcript : [] });
  });

  // Delete one saved exchange.
  app.delete('/api/mentor/history/:id', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    const id = Number((req.params as any).id);
    if (!Number.isInteger(id)) return reply.code(400).send({ error: 'bad id' });
    return deleteMentorExchange(uid, id);
  });

  // Explicit, user-initiated save of one exchange — hints are NOT kept otherwise.
  app.post('/api/mentor/history', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    const b = (req.body ?? {}) as { eventId?: number; hint?: string; code?: string };
    if (!b.eventId || !b.hint) return reply.code(400).send({ error: 'eventId and hint are required' });
    return saveMentorExchange(uid, Number(b.eventId), String(b.hint), b.code ? String(b.code) : undefined);
  });

  app.get('/api/mentor/suggestions', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    const platform = String((req.query as any)?.platform || 'codeforces');
    return getSuggestions(uid, platform);
  });

  app.get('/api/mentor/revisions', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    return { revisions: await getRevisions(uid) };
  });

  app.post('/api/mentor/revise', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    const b = (req.body ?? {}) as { itemId?: string; quality?: number };
    if (!b.itemId) return reply.code(400).send({ error: 'itemId is required' });
    return reviewRevision(uid, b.itemId, b.quality ?? 3);
  });
}
