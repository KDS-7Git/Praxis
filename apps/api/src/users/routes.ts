import type { FastifyInstance } from 'fastify';
import { query } from '../db.js';
import { getDemoUserId } from '../auth/service.js';

// Tables that carry a user_id and must be cleared when a user is deleted.
const USER_TABLES = [
  'platform_accounts', 'submissions', 'rating_history', 'activity_days', 'contest_reminders', 'mastery',
  'srs_state', 'mentor_events', 'quiz_attempts', 'lesson_progress', 'code_submissions',
  'practice_attempts', 'lab_instances', 'flag_submissions', 'lab_solves', 'lab_reveals', 'notifications', 'gen_jobs',
  'push_devices',
];

export async function userRoutes(app: FastifyInstance) {
  // List all profiles (demo mode is single-tenant-per-machine, so no auth needed here).
  app.get('/api/users', async () => {
    const res = await query(
      `select u.id, u.display_name, u.email, u.is_demo, u.created_at,
              (select count(*) from submissions s where s.user_id=u.id) as submissions,
              (select count(*) from platform_accounts p where p.user_id=u.id) as platforms
         from users u order by u.id`);
    return { users: res.rows.map((u: any) => ({
      id: u.id, displayName: u.display_name, email: u.email, isDemo: !!u.is_demo,
      submissions: Number(u.submissions), platforms: Number(u.platforms),
      createdAt: u.created_at ? new Date(u.created_at).toISOString() : null,
    })), demoUserId: getDemoUserId() };
  });

  // Create a new (empty) profile. Connect platforms afterward via /api/platforms.
  app.post('/api/users', async (req, reply) => {
    const b = (req.body ?? {}) as { displayName?: string; email?: string };
    const name = (b.displayName ?? '').trim();
    if (!name) return reply.code(400).send({ error: 'A profile name is required.' });
    const r = await query<{ id: number }>(
      'insert into users (display_name, email) values ($1,$2) returning id', [name, b.email ?? null]);
    return { id: r.rows[0].id, displayName: name };
  });

  // Delete a profile and all of its data. The demo profile cannot be deleted.
  app.delete('/api/users/:id', async (req, reply) => {
    const id = Number((req.params as any).id);
    if (!Number.isInteger(id)) return reply.code(400).send({ error: 'bad id' });
    const u = await query<{ is_demo: number }>('select is_demo from users where id=$1', [id]);
    if (!u.rows.length) return reply.code(404).send({ error: 'not found' });
    if (u.rows[0].is_demo) return reply.code(400).send({ error: 'The default profile cannot be deleted.' });
    for (const t of USER_TABLES) await query(`delete from ${t} where user_id=$1`, [id]).catch(() => {});
    await query('delete from users where id=$1', [id]);
    return { ok: true };
  });
}
