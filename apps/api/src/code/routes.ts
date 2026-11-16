import type { FastifyInstance } from 'fastify';
import { requireUser, rateLimited } from '../http.js';
import { query } from '../db.js';
import { D } from '../dialect.js';
import { runCode, runAgainstTests, supportedLanguages } from './runner.js';
import { generateEditorialPipeline, reviewCodePipeline } from '../ai/pipelines/review.js';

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
      const t0 = Date.now();
      const r = await runCode(b.language, b.code, b.stdin ?? '', 10000);
      return { ...r, ms: Date.now() - t0 }; // wall-clock incl. sandbox spin-up; UI shows it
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
      `select id, slug, title, language, difficulty, prompt, starter, tests, solution, ${D.jsonLen('tests')} as num_tests
         from code_exercises where slug=$1`, [(req.params as any).slug]);
    const row = res.rows[0];
    if (!row) return reply.code(404).send({ error: 'exercise not found' });
    // Expose the first 2 tests as worked SAMPLES (stdin → expected), like a LeetCode example;
    // the remaining tests stay hidden for judging. `solution` is the gated editorial.
    const tests: { stdin?: string; expected: string }[] = Array.isArray(row.tests) ? row.tests
      : (typeof row.tests === 'string' ? JSON.parse(row.tests || '[]') : (row.tests ?? []));
    const samples = tests.slice(0, 2).map((t) => ({ input: t.stdin ?? '', output: t.expected ?? '' }));
    return {
      id: row.id, slug: row.slug, title: row.title, language: row.language, difficulty: row.difficulty,
      prompt: row.prompt, starter: row.starter, num_tests: Number(row.num_tests) || tests.length,
      samples, editorial: row.solution || null, editorialLang: row.language,
    };
  });

  // On-demand editorial for an exercise (LLM-grounded, heuristic fallback).
  app.post('/api/code/exercises/:slug/editorial', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    if (rateLimited(req, reply, 'code-editorial', 12, 60000)) return;
    const slug = String((req.params as any).slug);
    const ex = await query<{ title: string; prompt: string; language: string; solution: string }>(
      'select title, prompt, language, solution from code_exercises where slug=$1', [slug]);
    if (!ex.rows.length) return reply.code(404).send({ error: 'exercise not found' });
    const r = ex.rows[0];
    // Through the editorial pipeline: the reference solution is RUN against the exercise's own
    // tests before it is described, and the finished editorial is cached by exercise content —
    // it is the same text for every reader, and regenerating it per request was ~30 s of local
    // model time to reproduce a byte-identical answer.
    return generateEditorialPipeline({ slug, title: r.title, prompt: r.prompt, language: r.language, solution: r.solution });
  });

  // AI code review of the user's current solution (optionally grounded in the exercise prompt).
  app.post('/api/code/review', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    if (rateLimited(req, reply, 'code-review', 12, 60000)) return;
    const b = (req.body ?? {}) as { language?: string; code?: string; slug?: string };
    if (!b.code) return reply.code(400).send({ error: 'code is required' });
    if (b.code.length > 100_000) return reply.code(413).send({ error: 'code too large' });
    let prompt: string | null = null;
    if (b.slug) {
      const ex = await query<{ prompt: string }>('select prompt from code_exercises where slug=$1', [b.slug]);
      prompt = ex.rows[0]?.prompt ?? null;
    }
    // Through the review pipeline, which RUNS the submitted code against the exercise's tests
    // before reviewing it and rejects a review that contradicts the result. The previous path
    // asked a model to guess at correctness while a sandbox capable of settling it sat unused.
    return reviewCodePipeline({ prompt, language: b.language ?? 'text', code: b.code, slug: b.slug ?? null });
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
    // SQL exercises aren't language-portable: their "stdin" is a seed script executed in the
    // same SQLite session as the submission, so judging them in a stdin-reading language (or
    // judging a stdin exercise as SQL) compares apples to parse errors.
    if ((row.language === 'sql') !== (language === 'sql')) {
      return reply.code(400).send({ error: row.language === 'sql' ? 'this exercise is judged as SQL' : 'SQL cannot solve a stdin → stdout exercise' });
    }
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
