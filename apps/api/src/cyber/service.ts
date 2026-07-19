import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { query } from '../db.js';
import { upsert, upsertNothing } from '../dialect.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const LABS_DIR = join(__dirname, '../../../../labs/templates');

export interface LabManifest {
  slug: string; title: string; category: string; difficulty: string;
  summary: string; guide: string; points?: number;
  containerPort: number; flag: string; requires?: string[];
  // 'guided' (walkthrough always shown) | 'practice' (spoiler-free brief; guide gated).
  mode?: 'guided' | 'practice'; brief?: string;
}

export function sha256(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}

/** Read a lab template's manifest from disk (server-side only; holds the flag). */
export async function readManifest(slug: string): Promise<LabManifest | null> {
  try {
    return JSON.parse(await readFile(join(LABS_DIR, slug, 'manifest.json'), 'utf8')) as LabManifest;
  } catch {
    return null;
  }
}

/** Load lab metadata (never the flag) into the DB. Idempotent. */
export async function seedLabs(log: (m: string) => void = () => {}): Promise<number> {
  let dirs: string[] = [];
  try { dirs = await readdir(LABS_DIR); } catch { return 0; }
  let count = 0;
  for (const slug of dirs) {
    const m = await readManifest(slug);
    if (!m) continue;
    await query(
      `insert into labs (slug, title, category, difficulty, summary, guide, requires, compose_ref, flag_hash, points, mode, brief)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       ${upsert('slug',
         'title=excluded.title, category=excluded.category, difficulty=excluded.difficulty, summary=excluded.summary, guide=excluded.guide, requires=excluded.requires, flag_hash=excluded.flag_hash, points=excluded.points, mode=excluded.mode, brief=excluded.brief',
         'title=values(title), category=values(category), difficulty=values(difficulty), summary=values(summary), guide=values(guide), requires=values(requires), flag_hash=values(flag_hash), points=values(points), mode=values(mode), brief=values(brief)')}`,
      [m.slug, m.title, m.category, m.difficulty, m.summary, m.guide, m.requires ?? [],
       slug, sha256(m.flag), m.points ?? 100, m.mode === 'practice' ? 'practice' : 'guided', m.brief ?? null],
    );
    count++;
  }
  log(`seeded ${count} cyber lab(s)`);
  return count;
}

export async function listLabs(userId: number) {
  const res = await query(
    `select l.id, l.slug, l.title, l.category, l.difficulty, l.summary, l.points, l.mode,
            (ls.user_id is not null) as solved
       from labs l
       left join lab_solves ls on ls.lab_id=l.id and ls.user_id=$1
      order by l.difficulty, l.title`,
    [userId],
  );
  return res.rows;
}

/** A cyber-specific overview: lab progress + connected cyber-platform ratings + CTF streak. */
export async function getCyberOverview(userId: number) {
  const { D } = await import('../dialect.js');
  const labs = await query<{ total: number; solved: number; points: number }>(
    `select (select count(*) from labs) as total,
            (select count(*) from lab_solves where user_id=$1) as solved,
            (select coalesce(sum(l.points),0) from lab_solves s join labs l on l.id=s.lab_id where s.user_id=$1) as points`,
    [userId]);
  const platforms = await query(
    `select platform, handle, rating, max_rating, place, avatar, status, last_synced_at
       from platform_accounts where user_id=$1 and platform in ('ctftime','tryhackme','hackthebox')`, [userId]);
  const days = await query<{ d: string }>(
    `select distinct ${D.dateStr('at')} as d from flag_submissions where user_id=$1 and correct=${D.true} order by d`, [userId]);
  const dayList = days.rows.map((r) => r.d);
  // simple current-streak of days with a flag capture
  let streak = 0; const set = new Set(dayList); const DAY = 86400000;
  let cursor = new Date(new Date().toISOString().slice(0, 10) + 'T00:00:00Z').getTime();
  const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  if (!set.has(iso(cursor))) cursor -= DAY;
  while (set.has(iso(cursor))) { streak++; cursor -= DAY; }
  const recent = await query(
    `select l.slug, l.title, l.category, l.points, s.solved_at from lab_solves s join labs l on l.id=s.lab_id
      where s.user_id=$1 order by s.solved_at desc limit 8`, [userId]);
  const t = labs.rows[0];
  return {
    labs: { solved: Number(t.solved), total: Number(t.total), points: Number(t.points) },
    activeDays: dayList.length, streak,
    platforms: platforms.rows.map((p: any) => ({ platform: p.platform, handle: p.handle, rating: p.rating, maxRating: p.max_rating, rank: p.place, avatar: p.avatar, status: p.status })),
    recent: recent.rows.map((r: any) => ({ slug: r.slug, title: r.title, category: r.category, points: r.points, solvedAt: new Date(r.solved_at).toISOString() })),
  };
}

export async function getLab(userId: number, slug: string) {
  const res = await query(
    `select l.id, l.slug, l.title, l.category, l.difficulty, l.summary, l.guide, l.brief, l.mode, l.points, l.requires,
            (ls.user_id is not null) as solved,
            (lr.user_id is not null) as revealed
       from labs l
       left join lab_solves ls on ls.lab_id=l.id and ls.user_id=$1
       left join lab_reveals lr on lr.lab_id=l.id and lr.user_id=$1
      where l.slug=$2`,
    [userId, slug],
  );
  return res.rows[0] ?? null;
}

/**
 * A client-safe lab view. For practice labs the walkthrough (`guide`) is withheld
 * until the learner explicitly reveals it — only a spoiler-free `brief` is sent.
 */
export async function getLabForClient(userId: number, slug: string) {
  const lab = await getLab(userId, slug);
  if (!lab) return null;
  const isPractice = lab.mode === 'practice';
  const revealed = Boolean(lab.revealed);
  // Has the user ever started this lab? Practice labs withhold the task brief until then.
  const startedRes = await query('select 1 from lab_instances where user_id=$1 and lab_id=$2 limit 1', [userId, lab.id]);
  const started = startedRes.rows.length > 0;
  // Currently-running instance drives the live countdown on the lab page.
  const runRes = await query<{ id: number; access_url: string; expires_at: any }>(
    `select id, access_url, expires_at from lab_instances
      where user_id=$1 and lab_id=$2 and status='running' order by started_at desc limit 1`, [userId, lab.id]);
  const run = runRes.rows[0];
  const running = run
    ? { instanceId: run.id, accessUrl: run.access_url, expiresAt: run.expires_at ? new Date(run.expires_at).toISOString() : null }
    : null;
  const briefVisible = !isPractice || started;
  const { guide, ...rest } = lab;
  return {
    ...rest,
    // Practice labs: task brief hidden until started; walkthrough hidden until revealed.
    guide: isPractice && !revealed ? null : guide,
    brief: briefVisible ? (lab.brief ?? null) : null,
    briefLocked: isPractice && !started,
    hasSolution: isPractice ? Boolean(guide) : false,
    revealed, started, running,
  };
}

/** Explicit, user-initiated solution reveal for a practice lab. Records the reveal. */
export async function revealLabSolution(userId: number, slug: string) {
  const lab = await getLab(userId, slug);
  if (!lab) return null;
  await query(
    `insert into lab_reveals (user_id, lab_id) values ($1,$2)
     ${upsertNothing('user_id, lab_id', 'lab_id')}`,
    [userId, lab.id],
  );
  return { slug, guide: lab.guide as string | null, revealed: true };
}
