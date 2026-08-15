/**
 * Skill roadmaps — the month→week→day treatment for EVERY learning domain, not just DSA.
 *
 * The DSA roadmap (ai/roadmap.ts) is driven by solved-problem coverage; these are driven by
 * curriculum progression: a domain's tracks in order are the stages, lessons are the steps,
 * and quizzes/practice banks/code exercises/labs are the practical layer attached to each.
 * Everything here is COMPUTED from live progress rather than persisted — the curriculum is
 * stable and lesson completion is monotonic, so a projection recomputed on request can never
 * drift from the truth the way a stored copy could. The only persisted state is the user's
 * choice of focus domains and pace (one `plans` row), because that is a decision, not a fact.
 */
import { query } from '../db.js';
import { upsert, D } from '../dialect.js';

const FOCUS_KIND = 'skillfocus';
const FOCUS_PERIOD = 'all';
export const DEFAULT_PACE = 2;      // lessons/day a focused domain aims for
const MAX_PACE = 10;

/** Which judged-exercise languages count as this domain's hands-on coding practice. */
const DOMAIN_LANGS: Record<string, string[]> = {
  dbms: ['sql'],
  os: ['c', 'bash'],
  tools: ['bash'],
  core: ['c'],
  cn: ['python'],
  webdev: ['javascript'],
  aiml: ['python'],
  lang: ['python', 'javascript', 'cpp', 'c', 'java', 'go', 'bash', 'sql'],
  dsa: ['python', 'cpp', 'javascript'],
};

/** practice_questions.domain values that name the same domain as tracks.domain. */
const PRACTICE_ALIAS: Record<string, string> = { 'system-design': 'systemdesign' };
const canonDomain = (d: string) => PRACTICE_ALIAS[d] ?? d;

const parsePayload = (p: any) => { try { return typeof p === 'string' ? JSON.parse(p) : p; } catch { return null; } };

// ── Focus state (which domains are on the daily plan, at what pace) ──────────
export interface FocusState { domains: Record<string, { pace: number; since: string }> }

export async function getSkillFocus(userId: number): Promise<FocusState> {
  const r = await query<{ payload: any }>(
    'select payload from plans where user_id=$1 and kind=$2 and period=$3',
    [userId, FOCUS_KIND, FOCUS_PERIOD]).catch(() => ({ rows: [] as any[] }));
  const p = r.rows.length ? parsePayload(r.rows[0].payload) : null;
  const domains: FocusState['domains'] = {};
  for (const [k, v] of Object.entries((p && p.domains) || {})) {
    const pace = Number((v as any)?.pace);
    domains[k] = {
      pace: Number.isFinite(pace) && pace >= 1 ? Math.min(MAX_PACE, Math.round(pace)) : DEFAULT_PACE,
      since: String((v as any)?.since ?? ''),
    };
  }
  return { domains };
}

export async function setSkillFocus(userId: number, domain: string, focused: boolean, pace?: number) {
  // The domain must actually exist as a curriculum — a focus row for a typo would sit in the
  // daily plan forever claiming a curriculum with zero lessons.
  const known = await query<{ one: number }>('select 1 as one from tracks where domain=$1 limit 1', [domain]);
  if (!known.rows.length) throw Object.assign(new Error(`unknown domain '${domain}'`), { statusCode: 404 });
  const cur = await getSkillFocus(userId);
  if (focused) {
    const prev = cur.domains[domain];
    const p = Number(pace);
    cur.domains[domain] = {
      pace: Number.isFinite(p) && p >= 1 ? Math.min(MAX_PACE, Math.round(p)) : (prev?.pace ?? DEFAULT_PACE),
      since: prev?.since || new Date().toISOString().slice(0, 10),
    };
  } else {
    delete cur.domains[domain];
  }
  await query(
    `insert into plans (user_id, kind, period, payload, updated_at) values ($1,$2,$3,$4,now())
     ${upsert('user_id, kind, period', 'payload=excluded.payload, updated_at=now()', 'payload=values(payload), updated_at=now()')}`,
    [userId, FOCUS_KIND, FOCUS_PERIOD, JSON.stringify({ domains: cur.domains })]);
  return { domain, focused, ...(cur.domains[domain] ?? {}) };
}

// ── Shared progress queries ──────────────────────────────────────────────────
interface TrackRow { id: number; domain: string; slug: string; title: string; summary: string | null; order_index: number; total: number; done: number; last_at: string | null }

async function trackProgressRows(userId: number): Promise<TrackRow[]> {
  const r = await query<any>(
    `select t.id as id, t.domain as domain, t.slug as slug, t.title as title, t.summary as summary,
            t.order_index as order_index,
            count(l.id) as total,
            sum(case when lp.completed then 1 else 0 end) as done,
            max(lp.completed_at) as last_at
       from tracks t
       join lessons l on l.track_id=t.id
       left join lesson_progress lp on lp.lesson_id=l.id and lp.user_id=$1
      group by t.id, t.domain, t.slug, t.title, t.summary, t.order_index
      order by t.order_index, t.title`, [userId]);
  return r.rows.map((x: any) => ({
    id: Number(x.id), domain: x.domain, slug: x.slug, title: x.title, summary: x.summary,
    order_index: Number(x.order_index), total: Number(x.total), done: Number(x.done ?? 0),
    last_at: x.last_at ? new Date(x.last_at).toISOString() : null,
  }));
}

/** Every not-yet-completed lesson, in curriculum order, grouped by domain. */
async function nextLessonsByDomain(userId: number): Promise<Map<string, { id: number; slug: string; title: string; kind: string; trackSlug: string; trackTitle: string }[]>> {
  const r = await query<any>(
    `select t.domain as domain, t.slug as track_slug, t.title as track_title,
            l.id as id, l.slug as slug, l.title as title, l.kind as kind
       from tracks t
       join lessons l on l.track_id=t.id
       left join lesson_progress lp on lp.lesson_id=l.id and lp.user_id=$1
      where coalesce(lp.completed, ${D.false}) = ${D.false}
      order by t.order_index, t.title, l.order_index`, [userId]);
  const m = new Map<string, any[]>();
  for (const x of r.rows) {
    const list = m.get(x.domain) ?? [];
    // A capped list per domain keeps this bounded no matter how big the catalogue grows;
    // nothing downstream shows more than a fortnight's worth.
    if (list.length < 60) list.push({ id: Number(x.id), slug: x.slug, title: x.title, kind: x.kind, trackSlug: x.track_slug, trackTitle: x.track_title });
    m.set(x.domain, list);
  }
  return m;
}

const pct = (done: number, total: number) => (total ? Math.round((done / total) * 100) : 0);

/** ISO date `days` days from now (UTC). */
const dateAhead = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

function projectFinish(remaining: number, pace: number): { days: number; date: string } | null {
  if (remaining <= 0) return null;
  const days = Math.max(1, Math.ceil(remaining / Math.max(1, pace)));
  return { days, date: dateAhead(days) };
}

// ── The hub: every domain's position at a glance ─────────────────────────────
export async function getSkillOverview(userId: number) {
  const [tracks, focus, nexts, quizRes, bankRes, attemptRes, exTotalRes, exPassRes, labTotal, labSolved] = await Promise.all([
    trackProgressRows(userId),
    getSkillFocus(userId),
    nextLessonsByDomain(userId),
    query<any>(
      `select t.domain as domain, count(distinct q.id) as total, count(distinct qa.quiz_id) as taken
         from tracks t
         join quizzes q on q.track_id=t.id
         left join quiz_attempts qa on qa.quiz_id=q.id and qa.user_id=$1
        group by t.domain`, [userId]).catch(() => ({ rows: [] as any[] })),
    query<any>('select domain, count(*) as n from practice_questions group by domain').catch(() => ({ rows: [] as any[] })),
    query<any>(
      `select q.domain as domain, count(*) as attempts, sum(case when a.correct then 1 else 0 end) as correct
         from practice_attempts a join practice_questions q on q.id=a.question_id
        where a.user_id=$1 group by q.domain`, [userId]).catch(() => ({ rows: [] as any[] })),
    query<any>('select language, count(*) as n from code_exercises group by language').catch(() => ({ rows: [] as any[] })),
    query<any>(
      `select e.language as language, count(distinct e.id) as n
         from code_submissions s join code_exercises e on e.id=s.exercise_id
        where s.user_id=$1 and s.ok=${D.true} group by e.language`, [userId]).catch(() => ({ rows: [] as any[] })),
    query<any>('select count(*) as n from labs').catch(() => ({ rows: [{ n: 0 }] })),
    query<any>('select count(distinct lab_id) as n from lab_solves where user_id=$1', [userId]).catch(() => ({ rows: [{ n: 0 }] })),
  ]);

  const quizByDomain = new Map<string, { total: number; taken: number }>();
  for (const q of quizRes.rows) quizByDomain.set(q.domain, { total: Number(q.total), taken: Number(q.taken ?? 0) });
  const bankByDomain = new Map<string, number>();
  for (const b of bankRes.rows) {
    const d = canonDomain(b.domain);
    bankByDomain.set(d, (bankByDomain.get(d) ?? 0) + Number(b.n));
  }
  const attemptsByDomain = new Map<string, { attempts: number; correct: number }>();
  for (const a of attemptRes.rows) {
    const d = canonDomain(a.domain);
    const cur = attemptsByDomain.get(d) ?? { attempts: 0, correct: 0 };
    cur.attempts += Number(a.attempts); cur.correct += Number(a.correct ?? 0);
    attemptsByDomain.set(d, cur);
  }
  const exTotal = new Map<string, number>(exTotalRes.rows.map((r: any) => [r.language, Number(r.n)]));
  const exPass = new Map<string, number>(exPassRes.rows.map((r: any) => [r.language, Number(r.n)]));

  const byDomain = new Map<string, TrackRow[]>();
  for (const t of tracks) { const l = byDomain.get(t.domain) ?? []; l.push(t); byDomain.set(t.domain, l); }

  const domains = [...byDomain.entries()].map(([domain, list]) => {
    const total = list.reduce((s, t) => s + t.total, 0);
    const done = list.reduce((s, t) => s + t.done, 0);
    const focused = !!focus.domains[domain];
    const pace = focus.domains[domain]?.pace ?? DEFAULT_PACE;
    const langs = DOMAIN_LANGS[domain] ?? [];
    const exercises = {
      total: langs.reduce((s, l) => s + (exTotal.get(l) ?? 0), 0),
      passed: langs.reduce((s, l) => s + (exPass.get(l) ?? 0), 0),
    };
    const att = attemptsByDomain.get(domain) ?? { attempts: 0, correct: 0 };
    return {
      domain,
      tracks: list.map((t) => ({ slug: t.slug, title: t.title, total: t.total, done: t.done, percent: pct(t.done, t.total), lastAt: t.last_at })),
      lessons: { done, total, percent: pct(done, total) },
      quizzes: quizByDomain.get(domain) ?? { total: 0, taken: 0 },
      practice: { questions: bankByDomain.get(domain) ?? 0, attempts: att.attempts, correct: att.correct },
      exercises,
      ...(domain === 'cyber' ? { labs: { total: Number(labTotal.rows[0]?.n ?? 0), solved: Number(labSolved.rows[0]?.n ?? 0) } } : {}),
      focused,
      pace,
      next: (nexts.get(domain) ?? []).slice(0, 2),
      projected: focused ? projectFinish(total - done, pace) : null,
    };
  }).sort((a, b) => {
    // Focused domains first (these are the live roadmaps), then by how far along.
    if (a.focused !== b.focused) return a.focused ? -1 : 1;
    return b.lessons.percent - a.lessons.percent || a.domain.localeCompare(b.domain);
  });

  const focusedList = domains.filter((d) => d.focused).map((d) => d.domain);
  return {
    domains,
    focused: focusedList,
    totals: {
      lessons: { done: domains.reduce((s, d) => s + d.lessons.done, 0), total: domains.reduce((s, d) => s + d.lessons.total, 0) },
      domains: domains.length,
    },
  };
}

// ── One domain, in full: stages → weekly slice → today ───────────────────────
export async function getSkillRoadmap(userId: number, domainRaw: string) {
  const domain = canonDomain(String(domainRaw));
  const [allTracks, focus] = await Promise.all([trackProgressRows(userId), getSkillFocus(userId)]);
  const list = allTracks.filter((t) => t.domain === domain);
  if (!list.length) return null;

  const trackIds = list.map((t) => t.id);
  const ids = trackIds.map((_, i) => `$${i + 2}`).join(',');
  const [lessonRes, quizRes, bankRes, exRows, activityRes, labRes] = await Promise.all([
    query<any>(
      `select l.id as id, l.track_id as track_id, l.slug as slug, l.title as title, l.kind as kind,
              l.order_index as order_index,
              coalesce(lp.completed, ${D.false}) as completed, lp.completed_at as completed_at
         from lessons l
         left join lesson_progress lp on lp.lesson_id=l.id and lp.user_id=$1
        where l.track_id in (${ids})
        order by l.order_index`, [userId, ...trackIds]),
    query<any>(
      `select q.id as id, q.track_id as track_id, q.title as title, q.lesson_id as lesson_id,
              max(qa.score) as best, count(qa.id) as attempts
         from quizzes q
         left join quiz_attempts qa on qa.quiz_id=q.id and qa.user_id=$1
        where q.track_id in (${ids})
        group by q.id, q.track_id, q.title, q.lesson_id`, [userId, ...trackIds]),
    query<any>(
      `select domain, difficulty, count(*) as n from practice_questions group by domain, difficulty`).catch(() => ({ rows: [] as any[] })),
    (async () => {
      const langs = DOMAIN_LANGS[domain] ?? [];
      if (!langs.length) return [] as { language: string; total: number; passed: number }[];
      const lids = langs.map((_, i) => `$${i + 1}`).join(',');
      const [tot, pass] = await Promise.all([
        query<any>(`select language, count(*) as n from code_exercises where language in (${lids}) group by language`, langs).catch(() => ({ rows: [] as any[] })),
        query<any>(
          `select e.language as language, count(distinct e.id) as n
             from code_submissions s join code_exercises e on e.id=s.exercise_id
            where s.user_id=$${langs.length + 1} and s.ok=${D.true} and e.language in (${lids})
            group by e.language`, [...langs, userId]).catch(() => ({ rows: [] as any[] })),
      ]);
      const p = new Map<string, number>(pass.rows.map((r: any) => [r.language, Number(r.n)]));
      return tot.rows.map((r: any) => ({ language: r.language, total: Number(r.n), passed: p.get(r.language) ?? 0 }));
    })(),
    query<any>(
      `select ${D.dateStr('lp.completed_at')} as d, count(*) as n
         from lesson_progress lp
         join lessons l on l.id=lp.lesson_id
        where lp.user_id=$1 and l.track_id in (${ids}) and lp.completed=${D.true}
          and lp.completed_at >= ${D.intervalAgo(28, 'day')}
        group by ${D.dateStr('lp.completed_at')}`, [userId, ...trackIds]).catch(() => ({ rows: [] as any[] })),
    domain === 'cyber'
      ? query<any>(
        `select l.category as category, count(*) as total,
                sum(case when s.user_id is not null then 1 else 0 end) as solved
           from labs l
           left join lab_solves s on s.lab_id=l.id and s.user_id=$1
          group by l.category order by l.category`, [userId]).catch(() => ({ rows: [] as any[] }))
      : Promise.resolve({ rows: [] as any[] }),
  ]);

  const lessonsByTrack = new Map<number, any[]>();
  for (const l of lessonRes.rows) {
    const arr = lessonsByTrack.get(Number(l.track_id)) ?? [];
    arr.push({
      id: Number(l.id), slug: l.slug, title: l.title, kind: l.kind,
      completed: Boolean(l.completed),
      completedAt: l.completed_at ? new Date(l.completed_at).toISOString() : null,
    });
    lessonsByTrack.set(Number(l.track_id), arr);
  }
  const quizzesByTrack = new Map<number, any[]>();
  for (const q of quizRes.rows) {
    const arr = quizzesByTrack.get(Number(q.track_id)) ?? [];
    arr.push({ id: Number(q.id), title: q.title, lessonId: q.lesson_id == null ? null : Number(q.lesson_id), best: q.best == null ? null : Number(q.best), attempts: Number(q.attempts ?? 0) });
    quizzesByTrack.set(Number(q.track_id), arr);
  }

  const stages = list.map((t) => ({
    slug: t.slug, title: t.title, summary: t.summary,
    total: t.total, done: t.done, percent: pct(t.done, t.total), lastAt: t.last_at,
    lessons: lessonsByTrack.get(t.id) ?? [],
    quizzes: quizzesByTrack.get(t.id) ?? [],
  }));

  // Position: the first incomplete lesson walking stages in order.
  let position: any = null;
  for (let si = 0; si < stages.length && !position; si++) {
    const l = stages[si].lessons.find((x: any) => !x.completed);
    if (l) position = { stage: stages[si].slug, stageTitle: stages[si].title, stageIndex: si, lesson: { id: l.id, slug: l.slug, title: l.title } };
  }

  const totalLessons = stages.reduce((s, t) => s + t.total, 0);
  const doneLessons = stages.reduce((s, t) => s + t.done, 0);
  const focused = !!focus.domains[domain];
  const pace = focus.domains[domain]?.pace ?? DEFAULT_PACE;

  // The week ahead: the next pace×7 lessons, in order — what "on track" means this week.
  const upcoming: any[] = [];
  for (const st of stages) {
    for (const l of st.lessons) {
      if (l.completed) continue;
      upcoming.push({ id: l.id, title: l.title, slug: l.slug, track: st.title, trackSlug: st.slug });
      if (upcoming.length >= pace * 7) break;
    }
    if (upcoming.length >= pace * 7) break;
  }

  // Monthly milestones: at this pace, when does each remaining stage cross the line?
  const milestones: { track: string; slug: string; remaining: number; finishBy: string }[] = [];
  let cum = 0;
  for (const st of stages) {
    const rem = st.total - st.done;
    if (rem <= 0) continue;
    cum += rem;
    milestones.push({ track: st.title, slug: st.slug, remaining: rem, finishBy: dateAhead(Math.max(1, Math.ceil(cum / Math.max(1, pace)))) });
  }

  // Practice banks for this domain (canonicalized so 'system-design' rows reach 'systemdesign').
  const banks = bankRes.rows
    .filter((b: any) => canonDomain(b.domain) === domain)
    .map((b: any) => ({ difficulty: b.difficulty, count: Number(b.n) }));

  const activity: Record<string, number> = {};
  for (const a of activityRes.rows) activity[a.d] = Number(a.n);

  return {
    domain,
    focused,
    pace,
    lessons: { done: doneLessons, total: totalLessons, percent: pct(doneLessons, totalLessons) },
    position,
    projected: projectFinish(totalLessons - doneLessons, pace),
    stages,
    week: { target: pace * 7, upcoming },
    month: { target: pace * 30, milestones: milestones.slice(0, 6) },
    practical: {
      quizzes: stages.flatMap((s) => s.quizzes.map((q: any) => ({ ...q, track: s.title }))),
      practiceBanks: banks,
      exercises: exRows,
      ...(domain === 'cyber' ? { labs: labRes.rows.map((r: any) => ({ category: r.category, total: Number(r.total), solved: Number(r.solved ?? 0) })) } : {}),
    },
    activity,
  };
}

// ── Daily-plan integration ───────────────────────────────────────────────────
/**
 * The skill items for one day of the daily plan.
 *
 * Today: for each focused domain, the lessons completed TODAY (they stay visible as done —
 * an item must never vanish the moment it is finished) topped up with the next incomplete
 * lessons to `pace`. A past date: the lessons that were actually completed that day, i.e.
 * observed history, never a reconstruction.
 */
export async function getSkillPlanItems(userId: number, date: string, isToday: boolean) {
  const focus = await getSkillFocus(userId);
  const focusedDomains = Object.keys(focus.domains);

  const doneRes = await query<any>(
    `select t.domain as domain, t.slug as track_slug, t.title as track_title,
            l.id as id, l.slug as slug, l.title as title
       from lesson_progress lp
       join lessons l on l.id=lp.lesson_id
       join tracks t on t.id=l.track_id
      where lp.user_id=$1 and lp.completed=${D.true} and ${D.dateStr('lp.completed_at')}=$2
      order by lp.completed_at`, [userId, date]).catch(() => ({ rows: [] as any[] }));
  const doneToday = doneRes.rows.map((r: any) => ({
    domain: r.domain, trackSlug: r.track_slug, trackTitle: r.track_title,
    id: Number(r.id), slug: r.slug, title: r.title, done: true,
  }));

  if (!isToday) {
    // History: what actually happened that day, across every domain.
    return { focused: focusedDomains, items: doneToday };
  }
  if (!focusedDomains.length) return { focused: [], items: doneToday };

  const nexts = await nextLessonsByDomain(userId);
  const items: any[] = [...doneToday.filter((d) => focusedDomains.includes(d.domain))];
  for (const domain of focusedDomains) {
    const pace = focus.domains[domain].pace ?? DEFAULT_PACE;
    const already = items.filter((i) => i.domain === domain).length;
    for (const l of (nexts.get(domain) ?? []).slice(0, Math.max(0, pace - already))) {
      items.push({ domain, ...l, done: false });
    }
  }
  return { focused: focusedDomains, items: items.slice(0, 12) };
}
