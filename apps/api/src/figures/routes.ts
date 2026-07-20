import type { FastifyInstance } from 'fastify';
import { requireUser, rateLimited } from '../http.js';
import { renderFigure, readCachedSvg, isValidHash, toolchainSync, FIGURE_KINDS, type FigureKind } from './render.js';

export async function figureRoutes(app: FastifyInstance) {
  /** Toolchain status, so the client can decide up-front whether to even try. */
  app.get('/api/figures/status', async () => {
    const tc = toolchainSync();
    return { available: tc.available, detail: tc.detail, kinds: FIGURE_KINDS };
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
