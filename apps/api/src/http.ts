import type { FastifyReply, FastifyRequest } from 'fastify';
import { resolveUserId } from './auth/service.js';

/** Return the acting user id, or send 401 and return null. */
export function requireUser(req: FastifyRequest, reply: FastifyReply): number | null {
  const uid = resolveUserId(req.headers.authorization, req.headers['x-praxis-user'] as string | undefined);
  if (uid == null) {
    reply.code(401).send({ error: 'Authentication required. Log in or use demo mode.' });
    return null;
  }
  return uid;
}

// ── Simple sliding-window rate limiter (in-memory) ───────────────────────────
const buckets = new Map<string, number[]>();
/**
 * Returns true and sends 429 if the caller exceeded `max` requests per `windowMs`
 * for the given `key` bucket. Keyed by bucket + client IP. Good enough for a
 * self-hosted app; swap for Redis-backed limiting when horizontally scaled.
 */
export function rateLimited(req: FastifyRequest, reply: FastifyReply, key: string, max: number, windowMs: number): boolean {
  const id = `${key}:${req.ip}`;
  const now = Date.now();
  const arr = (buckets.get(id) ?? []).filter((t) => now - t < windowMs);
  if (arr.length >= max) {
    reply.code(429).send({ error: 'Too many requests — slow down a moment.' });
    return true;
  }
  arr.push(now);
  buckets.set(id, arr);
  return false;
}

// Periodically drop empty buckets so the map can't grow unbounded.
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of buckets) if (!v.some((t) => now - t < 120000)) buckets.delete(k);
}, 120000).unref();
