import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { query } from '../db.js';
import { upsertNothing, D } from '../dialect.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PRACTICE_DIR = join(__dirname, '../../../../content/practice');
const RESOURCES_DIR = join(__dirname, '../../../../content/resources');
const md5 = (s: string) => createHash('md5').update(s).digest('hex');

/** Seed practice banks + resources from content/ files. Idempotent. */
export async function seedPracticeAndResources(log: (m: string) => void = () => {}): Promise<void> {
  // Practice questions: content/practice/*.json → { domain, topic, difficulty, questions:[{prompt,options,answer,explain}] }
  let pFiles: string[] = [];
  try { pFiles = (await readdir(PRACTICE_DIR)).filter((f) => f.endsWith('.json')); } catch { /* none */ }
  let pq = 0;
  for (const f of pFiles) {
    const bank = JSON.parse(await readFile(join(PRACTICE_DIR, f), 'utf8'));
    for (const b of Array.isArray(bank) ? bank : [bank]) {
      for (const q of b.questions ?? []) {
        const r = await query(
          `insert into practice_questions (qhash, domain, topic, difficulty, prompt, options, answer, explain_md, source)
           values ($1,$2,$3,$4,$5,$6,$7,$8,'seed') ${upsertNothing('qhash', 'id')}`,
          [md5(b.domain + q.prompt), b.domain, b.topic ?? b.domain, b.difficulty ?? 'beginner',
           q.prompt, JSON.stringify(q.options), q.answer, q.explain ?? null]);
        pq += r.rowCount ?? 0;
      }
    }
  }

  // Resources: content/resources/*.json → { domain, topic, level, items:[{title,url,kind,note}] }
  let rFiles: string[] = [];
  try { rFiles = (await readdir(RESOURCES_DIR)).filter((f) => f.endsWith('.json')); } catch { /* none */ }
  let rc = 0;
  for (const f of rFiles) {
    const data = JSON.parse(await readFile(join(RESOURCES_DIR, f), 'utf8'));
    for (const grp of Array.isArray(data) ? data : [data]) {
      let i = 0;
      for (const it of grp.items ?? []) {
        const r = await query(
          `insert into resources (domain, topic, title, url, kind, level, note, source, order_index)
           values ($1,$2,$3,$4,$5,$6,$7,'seed',$8) ${upsertNothing('topic, title', 'id')}`,
          [grp.domain, grp.topic ?? grp.domain, it.title, it.url ?? null, it.kind ?? 'article',
           grp.level ?? it.level ?? 'all', it.note ?? null, i++]);
        rc += r.rowCount ?? 0;
      }
    }
  }
  if (pq || rc) log(`seeded ${pq} practice question(s), ${rc} resource(s)`);
}

export async function practiceCounts() {
  const res = await query<{ domain: string; difficulty: string; n: string }>(
    `select domain, difficulty, count(*) as n from practice_questions group by domain, difficulty order by domain`);
  return res.rows.map((r) => ({ domain: r.domain, difficulty: r.difficulty, count: Number(r.n) }));
}

/** A randomized practice set (answers withheld). */
export async function getPracticeSet(opts: { domain?: string; difficulty?: string; n?: number }) {
  const params: any[] = []; const w: string[] = [];
  if (opts.domain) { params.push(opts.domain); w.push(`domain=$${params.length}`); }
  if (opts.difficulty) { params.push(opts.difficulty); w.push(`difficulty=$${params.length}`); }
  params.push(Math.min(30, Math.max(1, opts.n ?? 10)));
  const res = await query(
    `select id, domain, topic, difficulty, prompt, options from practice_questions
     ${w.length ? 'where ' + w.join(' and ') : ''} order by ${D.rand} limit $${params.length}`, params);
  return res.rows;
}

export async function submitPractice(userId: number, answers: { questionId: number; answer: number }[]) {
  let correct = 0;
  const review: any[] = [];
  for (const a of (answers ?? []).slice(0, 100)) { // cap to a sane set size
    const q = await query('select answer, explain_md from practice_questions where id=$1', [a.questionId]);
    if (!q.rows.length) continue;
    const ok = q.rows[0].answer === a.answer;
    if (ok) correct++;
    await query('insert into practice_attempts (user_id, question_id, correct) values ($1,$2,$3)', [userId, a.questionId, ok]);
    review.push({ questionId: a.questionId, correct: ok, answer: q.rows[0].answer, chosen: a.answer, explain: q.rows[0].explain_md });
  }
  const total = review.length; // number actually scored (existing questions, capped)
  return { score: total ? Math.round((correct / total) * 1000) / 10 : 0, correct, total, review };
}

export async function getResources(opts: { domain?: string; topic?: string; level?: string }) {
  const params: any[] = []; const w: string[] = [];
  if (opts.domain) { params.push(opts.domain); w.push(`domain=$${params.length}`); }
  if (opts.topic) { params.push(opts.topic); w.push(`topic=$${params.length}`); }
  if (opts.level && opts.level !== 'all') { params.push(opts.level); w.push(`(level=$${params.length} or level='all')`); }
  const res = await query(
    `select id, domain, topic, title, url, kind, level, note, body, source from resources
     ${w.length ? 'where ' + w.join(' and ') : ''} order by domain, topic, order_index limit 300`, params);
  return res.rows;
}

export async function resourceDomains() {
  const res = await query<{ domain: string; n: string }>(
    'select domain, count(*) as n from resources group by domain order by domain');
  return res.rows.map((r) => ({ domain: r.domain, count: Number(r.n) }));
}
