import type { FastifyInstance } from 'fastify';
import { requireUser, rateLimited } from '../http.js';
import { renderFigure, readCachedSvg, isValidHash, toolchainSync, FIGURE_KINDS, type FigureKind } from './render.js';
import { enqueueJob, attachFigure } from '../ai/generation.js';
import { FIGURE_STYLES, type FigureStyle } from '../ai/diagrams.js';
import { getProvider } from '../ai/provider.js';

export async function figureRoutes(app: FastifyInstance) {
  /** Toolchain status, so the client can decide up-front whether to even try. */
  app.get('/api/figures/status', async () => {
    const tc = toolchainSync();
    return { available: tc.available, detail: tc.detail, kinds: FIGURE_KINDS, styles: FIGURE_STYLES };
  });

  /**
   * Draw a figure to the caller's own written brief. Queued, and deliberately WRITE-FREE:
   * it returns a picture to look at, and `/api/figures/attach` is what puts one in an article.
   * `target`/`targetId` are grounding only — they make the figure use that article's notation
   * and pre-choose where it would go, so accepting it later costs nothing.
   */
  app.post('/api/figures/draft', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    // Each draft is a model call plus one or two LaTeX compiles, so it is rate-limited more
    // tightly than a plain render — regenerating is one click and easy to lean on.
    if (rateLimited(req, reply, 'figure-draft', 10, 60000)) return;
    if (getProvider().id === 'heuristic')
      return reply.code(400).send({ error: 'Drawing a figure needs a real AI provider. Set one in Settings, or AI_PROVIDER=ollama/anthropic.' });
    if (!toolchainSync().available)
      return reply.code(503).send({ error: 'LaTeX is not installed on this server, so figures cannot be drawn.', unavailable: true });

    const b = (req.body ?? {}) as { prompt?: unknown; style?: unknown; target?: unknown; targetId?: unknown; domain?: unknown };
    const prompt = String(b.prompt ?? '').trim();
    if (prompt.length < 8) return reply.code(400).send({ error: 'Describe the diagram you want — a sentence is enough.' });
    if (prompt.length > 1200) return reply.code(400).send({ error: 'That description is too long (1200 characters max).' });
    const style = FIGURE_STYLES.includes(b.style as FigureStyle) ? (b.style as FigureStyle) : 'auto';
    const target = b.target === 'lesson' || b.target === 'resource' ? b.target : undefined;
    const targetId = Number(b.targetId);
    if (target && (!Number.isInteger(targetId) || targetId <= 0))
      return reply.code(400).send({ error: 'targetId must accompany target.' });

    const jobId = await enqueueJob(uid, {
      kind: 'figure', prompt, style,
      ...(target ? { target, targetId } : {}),
      ...(typeof b.domain === 'string' && b.domain ? { domain: b.domain } : {}),
    });
    return { jobId, status: 'queued' };
  });

  /**
   * Put an approved figure into an article. The source is re-screened and re-compiled here
   * rather than trusted — see attachFigure — so a hand-rolled POST cannot write LaTeX into a
   * shared body that nobody has ever rendered.
   */
  app.post('/api/figures/attach', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    if (rateLimited(req, reply, 'figure-attach', 30, 60000)) return;
    const b = (req.body ?? {}) as Record<string, unknown>;
    const target = b.target === 'resource' ? 'resource' : b.target === 'lesson' ? 'lesson' : null;
    const id = Number(b.targetId);
    if (!target) return reply.code(400).send({ error: "target must be 'lesson' or 'resource'" });
    if (!Number.isInteger(id) || id <= 0) return reply.code(400).send({ error: 'targetId is required' });
    if (typeof b.tikz !== 'string' || !b.tikz.trim()) return reply.code(400).send({ error: 'tikz source is required' });

    const r = await attachFigure({
      target, id, tikz: b.tikz,
      caption: typeof b.caption === 'string' ? b.caption : undefined,
      concept: typeof b.concept === 'string' ? b.concept : undefined,
      anchor: typeof b.anchor === 'string' ? b.anchor : undefined,
    });
    if (!r.ok) return reply.code(r.code ?? 400).send({ error: r.error, ...(r.detail ? { detail: r.detail } : {}) });
    return r;
  });

  /** Compile a figure (or hit the cache) → { url, hash, cached }. */
  app.post('/api/figures', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    if (rateLimited(req, reply, 'figures', 30, 60000)) return;
    const b = (req.body ?? {}) as { kind?: string; source?: string };
    if (!b.kind || !FIGURE_KINDS.includes(b.kind as FigureKind))
      return reply.code(400).send({ error: `kind must be one of: ${FIGURE_KINDS.join(', ')}` });
    if (typeof b.source !== 'string' || !b.source.trim())
      return reply.code(400).send({ error: 'source is required' });

    const r = await renderFigure({ kind: b.kind as FigureKind, source: b.source });
    if (r.ok) return { url: r.url, hash: r.hash, cached: r.cached, bytes: r.bytes, ms: r.ms };

    // Distinguish the three failure modes so the client can react differently:
    // 503 + unavailable → fall back to showing the source as a code block;
    // 413 → source/output too big; 400 → the author's LaTeX is wrong (log included).
    const status = r.unavailable ? 503 : /too large/.test(r.error) ? 413 : r.timedOut ? 408 : 400;
    return reply.code(status).send({
      error: r.error,
      ...(r.detail ? { detail: r.detail } : {}),
      ...(r.log ? { log: r.log } : {}),
      ...(r.unavailable ? { unavailable: true } : {}),
      ...(r.timedOut ? { timedOut: true } : {}),
    });
  });

  /**
   * Serve a cached SVG. Deliberately UNAUTHENTICATED, and I think that reasoning holds:
   *  - the URL is a sha256 of the exact bytes it returns, so it is unguessable and leaks
   *    nothing an attacker did not already have (to know the URL you must know the source);
   *  - it is a static, immutable asset with no per-user content and no DB access;
   *  - it must work in a bare `<img src>`, which cannot carry the auth header this API uses.
   * If figures ever carry per-user data, this must be revisited — right now they are
   * authored lesson diagrams, i.e. the same content the lesson body already exposes.
   */
  app.get('/api/figures/:file', async (req, reply) => {
    const file = String((req.params as any).file ?? '');
    const m = /^([0-9a-f]{64})\.svg$/.exec(file);
    if (!m || !isValidHash(m[1])) return reply.code(400).send({ error: 'expected /api/figures/<sha256>.svg' });
    const svg = await readCachedSvg(m[1]);
    if (!svg) return reply.code(404).send({ error: 'figure not rendered — POST /api/figures first' });
    return reply
      .header('Content-Type', 'image/svg+xml; charset=utf-8')
      // Content-addressed ⇒ the bytes for this URL can never change ⇒ immutable.
      .header('Cache-Control', 'public, max-age=31536000, immutable')
      .header('ETag', `"${m[1]}"`)
      .send(svg);
  });
}
