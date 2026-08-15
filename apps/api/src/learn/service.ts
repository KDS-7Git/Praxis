import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { query } from '../db.js';
import { upsert, D } from '../dialect.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CONTENT_DIR = join(__dirname, '../../../../content/tracks');

interface ContentQuestion { prompt: string; options: string[]; answer: number; explain?: string; }
interface ContentQuiz { title: string; lessonSlug?: string; questions: ContentQuestion[]; }
interface ContentLesson { slug: string; title: string; kind?: string; body: string; }
interface ContentTrack {
  slug: string; title: string; domain: string; summary?: string; order?: number;
  lessons: ContentLesson[]; quizzes?: ContentQuiz[];
}

/** Load every content/tracks/*.json into the DB. Idempotent — safe every boot. */
export async function seedContent(log: (m: string) => void = () => {}): Promise<number> {
  let files: string[] = [];
  try { files = (await readdir(CONTENT_DIR)).filter((f) => f.endsWith('.json')); } catch { return 0; }
  let count = 0;
  for (const f of files) {
    const track = JSON.parse(await readFile(join(CONTENT_DIR, f), 'utf8')) as ContentTrack;
    const t = await query<{ id: number }>(
      `insert into tracks (slug, title, domain, summary, order_index)
       values ($1,$2,$3,$4,$5)
       ${upsert('slug',
         'title=excluded.title, domain=excluded.domain, summary=excluded.summary, order_index=excluded.order_index',
         'title=values(title), domain=values(domain), summary=values(summary), order_index=values(order_index)',
         true)}
       returning id`,
      [track.slug, track.title, track.domain, track.summary ?? null, track.order ?? 0],
    );
    const trackId = t.rows[0].id;
    const lessonIdBySlug = new Map<string, number>();
    for (let i = 0; i < track.lessons.length; i++) {
      const l = track.lessons[i];
      const lr = await query<{ id: number }>(
        `insert into lessons (track_id, slug, title, kind, body, order_index)
         values ($1,$2,$3,$4,$5,$6)
         ${upsert('track_id, slug',
           'title=excluded.title, kind=excluded.kind, body=excluded.body, order_index=excluded.order_index',
           'title=values(title), kind=values(kind), body=values(body), order_index=values(order_index)',
           true)}
         returning id`,
        [trackId, l.slug, l.title, l.kind ?? 'read', l.body, i],
      );
      lessonIdBySlug.set(l.slug, lr.rows[0].id);
    }
    // Re-seed only the seed-authored quizzes; keep anything AI-generated.
    //
    // This used to delete-and-reinsert, which re-minted every quiz's PRIMARY KEY on every
    // single boot. quiz_attempts.quiz_id is never remapped, so each restart orphaned 100% of
    // recorded attempts (ids had churned through ~2250 values for 79 quizzes) and getDayDetail
    // rendered past attempts with a null title. Upserting on the natural key (track_id, title)
    // keeps a quiz's id stable for its whole life while still refreshing its content.
    const seededTitles: string[] = [];
    for (const q of track.quizzes ?? []) {
      await query(
        `insert into quizzes (track_id, lesson_id, title, questions, generated_by)
         values ($1,$2,$3,$4,'seed')
         ${upsert('track_id, title',
           `lesson_id=excluded.lesson_id, questions=excluded.questions, generated_by='seed'`,
           `lesson_id=values(lesson_id), questions=values(questions), generated_by='seed'`)}`,
        [trackId, q.lessonSlug ? lessonIdBySlug.get(q.lessonSlug) ?? null : null, q.title, JSON.stringify(q.questions)],
      );
      seededTitles.push(q.title);
    }
    // A quiz dropped from the content file must still disappear — but only that one. Scoped to
    // generated_by='seed' so AI-generated quizzes are untouched, exactly as before.
    if (seededTitles.length) {
      await query(
        `delete from quizzes where track_id=$1 and generated_by='seed'
           and title not in (${seededTitles.map((_, k) => `$${k + 2}`).join(',')})`,
        [trackId, ...seededTitles]);
    } else {
      await query(`delete from quizzes where track_id=$1 and generated_by='seed'`, [trackId]);
    }
    count++;
  }
  log(`seeded ${count} learning track(s)`);
  return count;
}

export async function getTracks() {
  const res = await query(
    `select t.id, t.slug, t.title, t.domain, t.summary, t.order_index,
            (select count(*) from lessons l where l.track_id=t.id) as lessons
       from tracks t order by t.order_index, t.title`,
  );
  return res.rows;
}

export async function getTrack(slug: string, userId: number) {
  const t = await query('select * from tracks where slug=$1', [slug]);
  if (!t.rows.length) return null;
  const track = t.rows[0];
  const lessons = await query(
    `select l.id, l.slug, l.title, l.kind, l.order_index,
            coalesce(lp.completed,${D.false}) as completed
       from lessons l
       left join lesson_progress lp on lp.lesson_id=l.id and lp.user_id=$2
      where l.track_id=$1 order by l.order_index`,
    [track.id, userId],
  );
  const quizzes = await query('select id, title, lesson_id from quizzes where track_id=$1', [track.id]);
  return { ...track, lessons: lessons.rows, quizzes: quizzes.rows };
}

export async function getLesson(id: number) {
  const res = await query('select id, track_id, slug, title, kind, body from lessons where id=$1', [id]);
  return res.rows[0] ?? null;
}

export async function getQuiz(id: number) {
  const res = await query('select id, track_id, lesson_id, title, questions from quizzes where id=$1', [id]);
  if (!res.rows.length) return null;
  const quiz = res.rows[0];
  // Never ship answers to the client.
  const questions = (quiz.questions as ContentQuestion[]).map((q, i) => ({ i, prompt: q.prompt, options: q.options }));
  return { id: quiz.id, title: quiz.title, questions };
}

export async function submitQuiz(userId: number, quizId: number, answers: number[]) {
  const res = await query('select questions from quizzes where id=$1', [quizId]);
  if (!res.rows.length) return null;
  const questions = res.rows[0].questions as ContentQuestion[];
  let correct = 0;
  const review = questions.map((q, i) => {
    const chosen = answers[i];
    const ok = chosen === q.answer;
    if (ok) correct++;
    return { i, correct: ok, answer: q.answer, chosen, explain: q.explain ?? null };
  });
  const score = questions.length ? Math.round((correct / questions.length) * 1000) / 10 : 0;
  await query(
    `insert into quiz_attempts (user_id, quiz_id, score, total, answers)
     values ($1,$2,$3,$4,$5)`,
    [userId, quizId, score, questions.length, JSON.stringify(answers)],
  );
  return { score, correct, total: questions.length, review };
}

/**
 * Grade an arbitrary selection of quiz questions, addressed as (quizId, index)
 * pairs. `submitQuiz` can only score a whole quiz positionally, which makes it
 * useless for a test composed by sampling across several quizzes — the unasked
 * questions would count as wrong. This grades exactly what was asked and records
 * one attempt per contributing quiz, scored against that quiz's own subset.
 *
 * An item whose (quizId, i) no longer resolves used to be counted as WRONG while still
 * sitting in `total`, penalising the user for a question that does not exist. It is now
 * reported as skipped: `total` is what was ASKED, `scored` is what could be graded, `skipped`
 * is the difference, and `score` is computed over `scored`. Skipped items stay in `review`
 * with `skipped: true` so the caller can explain the gap rather than absorb it silently.
 * `submitPractice` in practice/service.ts reports the same four fields the same way.
 */
export async function gradeQuizItems(
  userId: number,
  items: { quizId: number; i: number; answer: number }[],
) {
  const quizIds = [...new Set(items.map((x) => Number(x.quizId)).filter(Number.isFinite))];
  if (!quizIds.length) return { score: 0, correct: 0, total: 0, scored: 0, skipped: 0, review: [] };
  const res = await query(
    `select id, questions from quizzes where id in (${quizIds.map((_, k) => `$${k + 1}`).join(',')})`,
    quizIds,
  );
  const banks = new Map<number, ContentQuestion[]>();
  for (const row of res.rows) banks.set(Number(row.id), row.questions as ContentQuestion[]);

  let correct = 0;
  let scored = 0;
  const perQuiz = new Map<number, { correct: number; total: number; answers: Record<number, number> }>();
  const review = items.map((it) => {
    const q = banks.get(Number(it.quizId))?.[it.i];
    if (!q) return { quizId: it.quizId, i: it.i, correct: false, skipped: true, answer: null, chosen: it.answer, explain: null };
    const ok = it.answer === q.answer;
    if (ok) correct++;
    scored++;
    const agg = perQuiz.get(it.quizId) ?? { correct: 0, total: 0, answers: {} };
    agg.total++; if (ok) agg.correct++; agg.answers[it.i] = it.answer;
    perQuiz.set(it.quizId, agg);
    return { quizId: it.quizId, i: it.i, correct: ok, skipped: false, answer: q.answer, chosen: it.answer, explain: q.explain ?? null };
  });

  for (const [quizId, agg] of perQuiz) {
    const score = agg.total ? Math.round((agg.correct / agg.total) * 1000) / 10 : 0;
    await query(
      `insert into quiz_attempts (user_id, quiz_id, score, total, answers) values ($1,$2,$3,$4,$5)`,
      [userId, quizId, score, agg.total, JSON.stringify(agg.answers)],
    );
  }
  const total = review.length; // what was ASKED
  return {
    score: scored ? Math.round((correct / scored) * 1000) / 10 : 0,
    correct, total, scored, skipped: total - scored, review,
  };
}

export async function markLessonComplete(userId: number, lessonId: number) {
  await query(
    `insert into lesson_progress (user_id, lesson_id, completed, completed_at)
     values ($1,$2,true,now())
     ${upsert('user_id, lesson_id', 'completed=true, completed_at=now()', 'completed=true, completed_at=now()')}`,
    [userId, lessonId],
  );
  return { ok: true };
}

const LANG_BY_TRACK: Record<string, string> = {
  'lang-python': 'python', 'lang-cpp': 'cpp', 'lang-javascript': 'javascript',
  'lang-java': 'java', 'lang-go': 'go', 'lang-bash': 'bash',
  'lang-c': 'c', 'lang-sql': 'sql',
  'dbms': 'sql', 'linux-fundamentals': 'bash', 'git-version-control': 'bash',
  'data-science': 'python', 'computer-organization': 'c',
  'operating-systems': 'c', 'os-internals': 'c',
};
/** Fallback judged-exercise language when the track itself doesn't name one. */
const LANG_BY_DOMAIN: Record<string, string> = {
  dbms: 'sql', os: 'c', core: 'c', tools: 'bash', webdev: 'javascript', aiml: 'python',
};

/** Suggest a runnable code exercise related to a lesson (so learners practice in code). */
export async function getLessonExercise(lessonId: number) {
  const l = await query<{ title: string; track_slug: string; domain: string }>(
    `select l.title, t.slug as track_slug, t.domain from lessons l join tracks t on t.id=l.track_id where l.id=$1`,
    [lessonId]);
  if (!l.rows.length) return null;
  const row = l.rows[0];
  const language = LANG_BY_TRACK[row.track_slug] ?? LANG_BY_DOMAIN[row.domain] ?? 'python';
  const ex = await query<{ slug: string; title: string; language: string; difficulty: string }>(
    `select slug, title, language, difficulty from code_exercises where language=$1 limit 40`, [language]);
  if (!ex.rows.length) return { language, exercise: null, lessonTitle: row.title };
  // Pick the exercise whose title best overlaps the lesson title. Only surface it when
  // there's a genuine topical match — otherwise return null so the lesson shows the
  // "generate a fresh problem" prompt instead of an unrelated (often generated) exercise.
  const words = new Set(row.title.toLowerCase().split(/\W+/).filter((w) => w.length > 3));
  let best: typeof ex.rows[0] | null = null, bestScore = 0;
  for (const e of ex.rows) {
    const score = e.title.toLowerCase().split(/\W+/).filter((w) => words.has(w)).length;
    if (score > bestScore) { bestScore = score; best = e; }
  }
  return { language, exercise: bestScore > 0 ? best : null, lessonTitle: row.title };
}

/**
 * Per-track progress in one query. The domain-level rollup below cannot drive a
 * course catalogue — every card needs its own completion — and fetching each
 * track's detail to derive it was 31 round-trips for one page.
 */
export async function getTrackProgress(userId: number) {
  const res = await query<{ slug: string; total: string; done: string; last_at: string | null }>(
    `select t.slug,
            count(l.id) as total,
            sum(case when lp.completed then 1 else 0 end) as done,
            max(lp.completed_at) as last_at
       from tracks t
       join lessons l on l.track_id=t.id
       left join lesson_progress lp on lp.lesson_id=l.id and lp.user_id=$1
      group by t.slug`,
    [userId],
  );
  return res.rows.map((r) => ({
    slug: r.slug,
    total: Number(r.total),
    done: Number(r.done),
    lastAt: r.last_at ?? null,
  }));
}

export async function getProgress(userId: number) {
  const res = await query<{ domain: string; total: string; done: string }>(
    `select t.domain,
            count(l.id) as total,
            sum(case when lp.completed then 1 else 0 end) as done
       from tracks t
       join lessons l on l.track_id=t.id
       left join lesson_progress lp on lp.lesson_id=l.id and lp.user_id=$1
      group by t.domain`,
    [userId],
  );
  return res.rows.map((r) => ({ domain: r.domain, total: Number(r.total), done: Number(r.done) }));
}
