import type { FastifyInstance } from 'fastify';
import { requireUser } from '../http.js';
import { getTracks, getTrack, getLesson, getQuiz, submitQuiz, gradeQuizItems, markLessonComplete, getProgress, getTrackProgress, getLessonExercise } from './service.js';
import { getSkillOverview, getSkillRoadmap, setSkillFocus } from './skillmap.js';
import { enqueueJob } from '../ai/generation.js';
import { getProvider } from '../ai/provider.js';

export async function learnRoutes(app: FastifyInstance) {
  // ── Skill roadmaps: every domain's month→week→day, driven by curriculum progression ──
  app.get('/api/skillmap', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    return getSkillOverview(uid);
  });
  app.get('/api/skillmap/:domain', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    const r = await getSkillRoadmap(uid, (req.params as any).domain);
    return r ?? reply.code(404).send({ error: 'no curriculum for that domain' });
  });
  app.post('/api/skillmap/:domain/focus', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    const b = (req.body ?? {}) as { focused?: boolean; pace?: number };
    try {
      return await setSkillFocus(uid, (req.params as any).domain, b.focused !== false, b.pace);
    } catch (e: any) {
      return reply.code(e?.statusCode ?? 500).send({ error: e?.message ?? 'could not update focus' });
    }
  });
  app.get('/api/learn/tracks', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    return { tracks: await getTracks() };
  });
  app.get('/api/learn/tracks/:slug', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    const t = await getTrack((req.params as any).slug, uid);
    return t ?? reply.code(404).send({ error: 'track not found' });
  });
  app.get('/api/learn/lessons/:id', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    const l = await getLesson(Number((req.params as any).id));
    return l ?? reply.code(404).send({ error: 'lesson not found' });
  });
  // A related runnable exercise so learners can practice the concept in code.
  app.get('/api/learn/lessons/:id/exercise', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    return (await getLessonExercise(Number((req.params as any).id))) ?? reply.code(404).send({ error: 'lesson not found' });
  });
  // Draw one or more extra TikZ figures into this lesson. Queued, not inline: planning + drawing +
  // a LaTeX compile (plus a repair pass) runs tens of seconds, which is well past what a request
  // should hold open. The client polls the returned jobId like any other generation job.
  app.post('/api/learn/lessons/:id/diagram', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    if (getProvider().id === 'heuristic') return reply.code(400).send({ error: 'Diagrams need a real AI provider (Ollama/Claude).' });
    const id = Number((req.params as any).id);
    const l = await getLesson(id);
    if (!l) return reply.code(404).send({ error: 'lesson not found' });
    const count = Number((req.body as any)?.count);
    const jobId = await enqueueJob(uid, {
      kind: 'diagram', target: 'lesson', targetId: id,
      figures: Number.isFinite(count) ? count : 2,
    });
    return { jobId, status: 'queued' };
  });
  // Generate a fresh coding exercise for this lesson's concept (local AI).
  app.post('/api/learn/lessons/:id/exercise/generate', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    if (getProvider().id === 'heuristic') return reply.code(400).send({ error: 'Generation needs a real AI provider (Ollama/Claude).' });
    const info = await getLessonExercise(Number((req.params as any).id));
    if (!info) return reply.code(404).send({ error: 'lesson not found' });
    const jobId = await enqueueJob(uid, { kind: 'code_exercise', language: info.language, topic: info.lessonTitle, difficulty: 'beginner' });
    return { jobId, status: 'queued', language: info.language };
  });
  app.post('/api/learn/lessons/:id/complete', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    return markLessonComplete(uid, Number((req.params as any).id));
  });
  app.get('/api/learn/quizzes/:id', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    const q = await getQuiz(Number((req.params as any).id));
    return q ?? reply.code(404).send({ error: 'quiz not found' });
  });
  app.post('/api/learn/quizzes/:id/submit', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    const answers = ((req.body ?? {}) as { answers?: number[] }).answers ?? [];
    const r = await submitQuiz(uid, Number((req.params as any).id), answers);
    return r ?? reply.code(404).send({ error: 'quiz not found' });
  });
  // Grade a test composed by sampling questions across several quizzes.
  app.post('/api/learn/quizzes/grade', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    const items = ((req.body ?? {}) as { items?: { quizId: number; i: number; answer: number }[] }).items ?? [];
    if (!Array.isArray(items) || items.length > 100) return reply.code(400).send({ error: 'items must be an array of at most 100 entries' });
    return gradeQuizItems(uid, items);
  });
  app.get('/api/learn/progress', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    // ?by=track gives per-track completion for the course catalogue; the
    // default stays the domain rollup so existing callers are unaffected.
    if ((req.query as any)?.by === 'track') return { progress: await getTrackProgress(uid) };
    return { progress: await getProgress(uid) };
  });
}
