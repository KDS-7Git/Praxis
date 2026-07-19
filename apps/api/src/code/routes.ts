import type { FastifyInstance } from 'fastify';
import { requireUser, rateLimited } from '../http.js';
import { query } from '../db.js';
import { D } from '../dialect.js';
import { runCode, runAgainstTests, supportedLanguages } from './runner.js';

export async function codeRoutes(app: FastifyInstance) {
  app.get('/api/code/languages', async () => ({ languages: supportedLanguages }));

  // Run arbitrary code once (sandboxed). Rate-limited by the global limiter.
  app.post('/api/code/run', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    if (rateLimited(req, reply, 'code-run', 20, 60000)) return;
    const b = (req.body ?? {}) as { language?: string; code?: string; stdin?: string };
    if (!b.language || !b.code) return reply.code(400).send({ error: 'language and code are required' });
    if (!supportedLanguages.includes(b.language)) return reply.code(400).send({ error: 'unsupported language' });
    if (b.code.length > 100_000) return reply.code(413).send({ error: 'code too large' });
    if ((b.stdin?.length ?? 0) > 100_000) return reply.code(413).send({ error: 'stdin too large' });
    try {
      const r = await runCode(b.language, b.code, b.stdin ?? '', 10000);
      return r;
    } catch (e: any) {
      return reply.code(500).send({ error: e.message ?? 'run failed' });
    }
  });

  app.get('/api/code/exercises', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    const lang = (req.query as any)?.language as string | undefined;
    const diff = (req.query as any)?.difficulty as string | undefined;
    const params: any[] = []; const w: string[] = [];
    if (lang) { params.push(lang); w.push(`language=$${params.length}`); }
    if (diff) { params.push(diff); w.push(`difficulty=$${params.length}`); }
    const res = await query(
      `select id, slug, title, language, difficulty, source from code_exercises
       ${w.length ? 'where ' + w.join(' and ') : ''} order by difficulty, title limit 100`, params);
    return { exercises: res.rows };
  });

  app.get('/api/code/exercises/:slug', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    const res = await query(
      `select id, slug, title, language, difficulty, prompt, starter, ${D.jsonLen('tests')} as num_tests
         from code_exercises where slug=$1`, [(req.params as any).slug]);
    return res.rows[0] ?? reply.code(404).send({ error: 'exercise not found' });
  });

  // Judge a submission against the exercise's hidden tests.
  app.post('/api/code/exercises/:slug/submit', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    if (rateLimited(req, reply, 'code-judge', 30, 60000)) return;
    const b = (req.body ?? {}) as { language?: string; code?: string };
    if (!b.code) return reply.code(400).send({ error: 'code is required' });
    if (b.code.length > 100_000) return reply.code(413).send({ error: 'code too large' });
    const ex = await query('select id, language, tests from code_exercises where slug=$1', [(req.params as any).slug]);
    if (!ex.rows.length) return reply.code(404).send({ error: 'exercise not found' });
    const row = ex.rows[0];
    const language = b.language ?? row.language;
    if (!supportedLanguages.includes(language)) return reply.code(400).send({ error: 'unsupported language' });
    try {
      const outcome = await runAgainstTests(language, b.code, row.tests);
      await query(
        `insert into code_submissions (user_id, exercise_id, language, code, passed, total, ok, detail)
         values ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [uid, row.id, language, b.code, outcome.passed, outcome.total, outcome.ok, JSON.stringify(outcome.results)]);
      // Only reveal per-test pass/fail (+ own output), never the expected outputs.
      return { passed: outcome.passed, total: outcome.total, ok: outcome.ok,
        results: outcome.results.map((r) => ({ i: r.i, pass: r.pass, timedOut: r.timedOut })) };
    } catch (e: any) {
      return reply.code(500).send({ error: e.message ?? 'judge failed' });
    }
  });
}
