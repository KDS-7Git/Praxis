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
    // Refuse to hash a flag that is not a real flag. `sha256(m.flag)` will happily hash the string
    // "undefined" (a template-literal accident), and the lab then scores for anyone who types that
    // word — which is exactly what shipped for a 300-point lab. Skip it loudly instead.
    if (!/^praxis\{.+\}$/.test(String(m.flag ?? ''))) {
      log(`skipped lab "${slug}": flag is not of the form praxis{...} (got ${JSON.stringify(m.flag)})`);
      continue;
    }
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
  // Ordering on the difficulty STRING sorted it alphabetically — easy, hard, medium — and the
  // column carries BOTH vocabularies (beginner/easy…), so rank it explicitly. A CASE in the
  // ORDER BY is the one form that behaves identically on MySQL and Postgres.
  const res = await query(
    `select l.id, l.slug, l.title, l.category, l.difficulty, l.summary, l.points, l.mode,
            (ls.user_id is not null) as solved
       from labs l
       left join lab_solves ls on ls.lab_id=l.id and ls.user_id=$1
      order by case lower(l.difficulty)
                 when 'beginner' then 1 when 'easy' then 1
                 when 'intermediate' then 2 when 'medium' then 2
                 when 'advanced' then 3 when 'hard' then 3
                 else 4 end,
               l.title`,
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
  // Streak days come from lab_solves, one row per lab ever captured, so a day only counts if a NEW
  // lab was solved on it. Reading correct flag_submissions instead let the same flag, retyped daily,
  // extend this streak while the heatmap card directly below it (deduped per user+lab) stayed blank.
  const days = await query<{ d: string }>(
    `select distinct ${D.dateStr('solved_at')} as d from lab_solves where user_id=$1 order by d`, [userId]);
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
  // A CAPTURED flag is proof of attempt too. Gating on the instance row alone locked the brief and
  // the walkthrough away from someone who had already solved the lab — startLab only records a row
  // once the container answers, so a crash-on-boot (or a solve from a torn-down run) leaves none.
  // A RECORDED REVEAL is proof of attempt as well, and folding it in here is what makes the old
  // self-contradictory payload unrepresentable. revealLabSolution is the only writer of
  // lab_reveals and it refuses to write without an attempt, so `revealed` already IMPLIES
  // `attempted`; re-checking it on read only let the two disagree. Two rows written by the
  // earlier ungated code (practice-xor-note) did exactly that and came back as
  // revealed:true + hasSolution:true + guide:null with no reason given — the reveal button
  // vanished and the walkthrough never appeared. Now a reveal shows the brief AND the guide.
  const attempted = started || Boolean(lab.solved) || revealed;
  // Currently-running instance drives the live countdown on the lab page.
  const runRes = await query<{ id: number; access_url: string; expires_at: any }>(
    `select id, access_url, expires_at from lab_instances
      where user_id=$1 and lab_id=$2 and status='running' order by started_at desc limit 1`, [userId, lab.id]);
  const run = runRes.rows[0];
  const running = run
    ? { instanceId: run.id, accessUrl: run.access_url, expiresAt: run.expires_at ? new Date(run.expires_at).toISOString() : null }
    : null;
  const briefVisible = !isPractice || attempted;
  // The WRITE gate in revealLabSolution is the whole gate: it refuses to record a reveal for a lab
  // the learner has not attempted, so a reveal row can only exist behind a real attempt. Reading
  // `revealed` alone is therefore both sufficient and the only self-consistent choice.
  const guideVisible = !isPractice || revealed;
  const { guide, ...rest } = lab;
  // Whitespace is not a walkthrough. `Boolean(guide)` called a lab with an empty/blank `guide`
  // column solvable-by-reveal, which is what pointed the client at a reveal that can only refuse.
  const hasWalkthrough = Boolean(String(guide ?? '').trim());
  return {
    ...rest,
    // Practice labs: task brief hidden until attempted; walkthrough hidden until revealed.
    guide: guideVisible && hasWalkthrough ? guide : null,
    brief: briefVisible ? (lab.brief ?? null) : null,
    briefLocked: isPractice && !attempted,
    hasSolution: isPractice ? hasWalkthrough : false,
    revealed, started, running,
  };
}

/** A reveal that did not happen, and why. `reason` is for code, `error` is for the reader. */
export type RevealRefusal = { error: string; reason: 'not-started' | 'no-walkthrough'; started?: boolean };
/** A reveal that happened. `guide` is non-empty by construction — see revealLabSolution. */
export type RevealResult = { slug: string; guide: string; revealed: true };

/**
 * Explicit, user-initiated solution reveal for a practice lab. Records the reveal.
 * Returns null when the lab does not exist, or a `RevealRefusal` carrying a human-readable
 * `error` when there is nothing to reveal or the learner has not started it yet — never a
 * silent empty payload, and never a reveal recorded for a walkthrough that does not exist.
 */
export async function revealLabSolution(userId: number, slug: string): Promise<RevealRefusal | RevealResult | null> {
  const lab = await getLab(userId, slug);
  if (!lab) return null;
  // A solved lab has self-evidently been attempted; only an untouched one is refused. Checking the
  // instance row alone told a user who had already captured the flag that they had not tried yet.
  if (lab.mode === 'practice' && !lab.solved) {
    const startedRes = await query('select 1 from lab_instances where user_id=$1 and lab_id=$2 limit 1', [userId, lab.id]);
    if (startedRes.rows.length === 0) {
      return { error: 'Start this lab before revealing its walkthrough — the solution unlocks once you have actually attempted it.', reason: 'not-started', started: false };
    }
  }
  // Check BEFORE recording. This used to insert the reveal row and then hand back
  // { guide: null, revealed: true } with a 200, so the client toasted "the walkthrough is not
  // available", the reveal was permanently on record, and the button never came back — the
  // learner was charged for a reveal they never got. A missing walkthrough is a lab-authoring
  // defect (a lab seeded with an empty `guide`), so say that instead of pretending to succeed.
  const guide = String(lab.guide ?? '').trim();
  if (!guide) {
    return {
      error: 'This lab has no walkthrough recorded, so there is nothing to reveal. Nothing was unlocked — please report the lab, it was published without its solution text.',
      reason: 'no-walkthrough',
    };
  }
  await query(
    `insert into lab_reveals (user_id, lab_id) values ($1,$2)
     ${upsertNothing('user_id, lab_id', 'lab_id')}`,
    [userId, lab.id],
  );
  return { slug, guide, revealed: true };
}
