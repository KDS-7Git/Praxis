import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { query } from '../db.js';
import { upsert, upsertNothing, D } from '../dialect.js';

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
        // Refresh seed rows in place (same qhash = same prompt): options, answer
        // and explanation are edited over time — de-gaming the distractors, fixing
        // a wrong answer — and a DO-NOTHING upsert would silently keep the stale
        // version forever. Update the mutable fields; ids (and any attempts) survive.
        const r = await query(
          `insert into practice_questions (qhash, domain, topic, difficulty, prompt, options, answer, explain_md, source)
           values ($1,$2,$3,$4,$5,$6,$7,$8,'seed')
           ${upsert('qhash',
             "topic=excluded.topic, difficulty=excluded.difficulty, options=excluded.options, answer=excluded.answer, explain_md=excluded.explain_md, source='seed'",
             'topic=values(topic), difficulty=values(difficulty), options=values(options), answer=values(answer), explain_md=values(explain_md)')}`,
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

/**
 * Grade a practice submission.
 *
 * `total` is how many questions were ASKED (after the cap) — not how many happened to still
 * exist. Previously an unresolvable question id was `continue`d past and the denominator
 * quietly became the survivor count: answer 10, have 3 ids deleted, and you were scored out
 * of 7 while the percentage was presented as absolute. The reverse (counting a missing
 * question as WRONG) is no better, because the user cannot be wrong about a question that no
 * longer exists.
 *
 * So neither: `score` is computed over the questions that could actually be graded
 * (`scored`), and `skipped` is returned alongside so the caller can EXPLAIN a discrepancy
 * between `total` and `scored` instead of the denominator silently shifting under it.
 * Skipped items appear in `review` with `skipped: true`, so which ones is visible too.
 * `gradeQuizItems` in learn/service.ts reports the same four fields the same way.
 */
export async function submitPractice(userId: number, answers: { questionId: number; answer: number }[]) {
  let correct = 0;
  let scored = 0;
  const asked = (answers ?? []).slice(0, 100); // cap to a sane set size
  const review: any[] = [];
  for (const a of asked) {
    const q = await query('select answer, explain_md from practice_questions where id=$1', [a.questionId]);
    if (!q.rows.length) {
      review.push({ questionId: a.questionId, correct: false, skipped: true, answer: null, chosen: a.answer, explain: null });
      continue;
    }
    const ok = q.rows[0].answer === a.answer;
    if (ok) correct++;
    scored++;
    await query('insert into practice_attempts (user_id, question_id, correct) values ($1,$2,$3)', [userId, a.questionId, ok]);
    review.push({ questionId: a.questionId, correct: ok, skipped: false, answer: q.rows[0].answer, chosen: a.answer, explain: q.rows[0].explain_md });
  }
  const total = asked.length;
  return {
    score: scored ? Math.round((correct / scored) * 1000) / 10 : 0,
    correct, total, scored, skipped: total - scored, review,
  };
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
