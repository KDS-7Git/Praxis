import type { FastifyInstance } from 'fastify';
import { config } from '../config.js';
import { register, login, resolveUserId } from './service.js';
import { query } from '../db.js';

export async function authRoutes(app: FastifyInstance) {
  app.get('/api/auth/config', async () => ({ authMode: config.authMode }));

  app.post('/api/auth/register', async (req, reply) => {
    if (config.authMode !== 'multi') return reply.code(400).send({ error: 'Registration is disabled in demo mode.' });
    const b = (req.body ?? {}) as { email?: string; password?: string; displayName?: string };
    try {
      return await register(b.email ?? '', b.password ?? '', b.displayName);
    } catch (e: any) {
      return reply.code(e.statusCode ?? 400).send({ error: e.message });
    }
  });

  app.post('/api/auth/login', async (req, reply) => {
    const b = (req.body ?? {}) as { email?: string; password?: string };
    try {
      return await login(b.email ?? '', b.password ?? '');
    } catch (e: any) {
      return reply.code(e.statusCode ?? 401).send({ error: e.message });
    }
  });

  app.get('/api/auth/me', async (req, reply) => {
    const uid = resolveUserId(req.headers.authorization);
    if (uid == null) return reply.code(401).send({ error: 'Not authenticated' });
    const res = await query('select id, email, display_name, is_demo from users where id=$1', [uid]);
    const u = res.rows[0];
    return { id: u.id, email: u.email, displayName: u.display_name, isDemo: u.is_demo };
  });
}
