/**
 * Hierarchical adaptive planning: a monthly roadmap → weekly plans → a daily track that is
 * DERIVED from the active week (see getDailyPlan). Every level is persisted (table `plans`)
 * so it is stable across the period and fully visible to the user. Heuristic by default
 * (works offline); an LLM coach-note is layered on when a real provider is configured.
 */
import { query } from '../db.js';
import { upsert, D } from '../dialect.js';
import { getCoverage, MASTER_TOPICS } from './topics.js';
import { scheduleByReadiness, readinessNote, statusMap } from './prereq.js';
import { generate } from './provider.js';
import { getUpcomingContests } from '../contests/service.js';
import { canonicalTag } from './problemsets.js';
import { getSetting } from '../settings.js';

// ── date helpers (server-time; normal runtime, not a workflow) ──
function monthKey(d: Date): string { return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`; }
function isoWeek(d: Date): { year: number; week: number } {
  const date = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((date.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  return { year: date.getUTCFullYear(), week };
}
function isoWeekKey(d: Date): string { const { year, week } = isoWeek(d); return `${year}-W${String(week).padStart(2, '0')}`; }
function weeksOfMonth(mk: string): string[] {
  const [y, m] = mk.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const keys: string[] = []; const seen = new Set<string>();
  for (let day = 1; day <= last; day++) {
    const k = isoWeekKey(new Date(Date.UTC(y, m - 1, day)));
    if (!seen.has(k)) { seen.add(k); keys.push(k); }
  }
  return keys;
}
const parsePayload = (p: any) => { try { return typeof p === 'string' ? JSON.parse(p) : p; } catch { return null; } };

async function loadPlan(userId: number, kind: string, period: string): Promise<any | null> {
  const r = await query<{ payload: any }>('select payload from plans where user_id=$1 and kind=$2 and period=$3', [userId, kind, period]);
  return r.rows.length ? parsePayload(r.rows[0].payload) : null;
}
/**
 * Persist a plan, ARCHIVING whatever it replaces. Regenerating used to overwrite `payload`
 * in place, so the plan a user had already started working to vanished with no way back.
 * The outgoing version is copied into plan_versions first, making a regenerate reversible
 * and the prior plan inspectable.
 */
async function savePlan(userId: number, kind: string, period: string, payload: any): Promise<void> {
  await query(
    `insert into plan_versions (user_id, kind, period, payload, created_at)
     select user_id, kind, period, payload, now() from plans
      where user_id=$1 and kind=$2 and period=$3`,
    [userId, kind, period]).catch(() => { /* archiving must never block the save */ });
  await query(
    `insert into plans (user_id, kind, period, payload, updated_at) values ($1,$2,$3,$4,now())
     ${upsert('user_id, kind, period', 'payload=excluded.payload, updated_at=now()', 'payload=values(payload), updated_at=now()')}`,
    [userId, kind, period, JSON.stringify(payload)]);
}

/** Archived earlier versions of one plan period, newest first. */
export async function getPlanVersions(userId: number, kind: string, period: string, limit = 10) {
  const r = await query<{ id: number; payload: any; created_at: string }>(
    `select id, payload, created_at from plan_versions
      where user_id=$1 and kind=$2 and period=$3 order by id desc limit $4`,
    [userId, kind, period, limit]);
  return r.rows.map((v) => ({ id: v.id, replacedAt: new Date(v.created_at).toISOString(), plan: parsePayload(v.payload) }));
}

// Fisher-Yates shuffle (Math.random is fine here — normal request handler, not a workflow).
function shuffle<T>(a: T[]): T[] { const r = a.slice(); for (let i = r.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [r[i], r[j]] = [r[j], r[i]]; } return r; }

// ── builders ──
/**
 * The learner's ACTUAL solve rate, per week, over the last 8 weeks.
 *
 * The month's target used to be `max(4, topics.length * 4)` per week — four problems per topic,
 * chosen by nobody, identical for a learner who solves twenty problems a week and one who solves
 * two. A target that ignores the evidence is not a target, it is decoration: too low and it is
 * met by Tuesday, too high and it is abandoned in week one, and either way the plan stops meaning
 * anything. The data to do better has been sitting in `submissions` the whole time.
 *
 * Returns null when there is not enough history to say — a brand-new account genuinely has no
 * observed rate, and inventing one from two days of data would be worse than the constant.
 */
async function observedWeeklySolves(userId: number): Promise<{ perWeek: number; weeks: number } | null> {
  const r = await query<{ d: string; n: number }>(
    `select ${D.dateStr('submitted_at')} as d, count(distinct platform_problem_id) as n
       from submissions
      where user_id=$1 and verdict='OK' and submitted_at >= ${D.intervalAgo(56, 'day')}
      group by ${D.dateStr('submitted_at')}`, [userId]).catch(() => ({ rows: [] as any[] }));
  if (!r.rows.length) return null;
  const total = r.rows.reduce((s, x) => s + Number(x.n), 0);
  // Span from the first ACTIVE day, not a flat 56: someone who started ten days ago should be
  // measured over ten days, or their rate reads as a seventh of what it is.
  const days = r.rows.map((x) => Date.parse(`${x.d}T00:00:00Z`)).sort((a, b) => a - b);
  const spanDays = Math.max(7, Math.round((Date.now() - days[0]) / 86_400_000));
  const activeDays = r.rows.length;
  // Fewer than four active days is not a rate, it is an anecdote.
  if (activeDays < 4 || total < 6) return null;
  return { perWeek: Math.max(1, Math.round((total / spanDays) * 7)), weeks: Math.round(spanDays / 7) };
}

async function buildMonth(userId: number, mk: string, vary = false): Promise<any> {
  const coverage = await getCoverage(userId);
  const rank: Record<string, number> = { weak: 0, untouched: 1, learning: 2, strong: 3 };
  // Attack weak first, then untouched gaps, then shore up learning topics. On a regenerate
  // (`vary`) we shuffle WITHIN each status tier so the plan visibly reshuffles while keeping
  // the same sensible priority order (weak → untouched → learning).
  const base = coverage.topics.filter((t) => t.status !== 'strong');
  const priority = vary
    ? (['weak', 'untouched', 'learning'] as const).flatMap((st) => shuffle(base.filter((t) => t.status === st)))
    : base.sort((a, b) => (rank[a.status] - rank[b.status]) || (a.solved - b.solved));

  // ── Prerequisites ──
  // Priority order says WHAT is most worth doing; it has nothing to say about what the learner is
  // ready for, and on real data the two disagree badly. Status alone put Segment Trees / BIT in
  // week 2 and Trees in week 3 on this account, because one incidental solve promotes a topic to
  // `weak` and `weak` outranks `untouched` unconditionally. `scheduleByReadiness` keeps the
  // priority order everywhere the dependency graph does not object — see ai/prereq.ts.
  const pool = scheduleByReadiness(priority, () => 0); // already sorted; keep that order as the tie-break
  const status = statusMap(coverage.topics);

  const weekKeys = weeksOfMonth(mk);
  // Spread the pool ACROSS the weeks rather than packing it into the first ceil(n/weeks).
  // `Math.ceil` left the tail empty: 19 topics over 6 weeks packed 4 into each of weeks 1-5 and
  // left week 6 with none, which the UI then rendered as a real week themed
  // "Consolidation & mixed practice" containing nothing to do. Slicing by proportion gives every
  // week a share and never produces an empty one while topics remain.
  const nWeeks = Math.max(1, weekKeys.length);
  const bounds = (i: number) => Math.round((pool.length * i) / nWeeks);

  // The observed rate, shared across the month's weeks. A week's target is that rate, not a
  // constant times the topic count.
  const observed = await observedWeeklySolves(userId);
  const weeks = weekKeys.map((wk, i) => {
    const topics = pool.slice(bounds(i), bounds(i + 1)).map((t) => ({
      slug: t.slug, label: t.label, status: t.status,
      // Why this topic sits here rather than earlier. Null for a topic with nothing outstanding
      // in front of it, which is most of them.
      readiness: readinessNote(t.slug, status),
    }));
    // Aim slightly above the observed rate (10%) so the plan asks for progress, and floor it at
    // one problem per topic so a light week is still a week. With no history, the old constant.
    const target = observed
      ? Math.max(topics.length, Math.round(observed.perWeek * 1.1))
      : Math.max(4, topics.length * 4);
    return { period: wk, theme: topics[0]?.label || 'Consolidation & mixed practice', topics, targetSolves: target };
  });
  const targetCoverage = Math.min(100, coverage.summary.percent + 12);
  const month: any = {
    period: mk,
    goal: {
      targetCoverage, fromCoverage: coverage.summary.percent,
      targetSolves: weeks.reduce((s, w) => s + w.targetSolves, 0),
      // The basis of the number, so it can be argued with. A target nobody can trace is a target
      // nobody believes.
      basis: observed
        ? `${observed.perWeek} solved/week over the last ${observed.weeks} weeks, +10%`
        : 'no solve history yet — using the default of 4 problems per planned topic',
      note: `Clear weak & untouched topics to lift coverage from ${coverage.summary.percent}% toward ${targetCoverage}%.`,
    },
    weeks, coverage: coverage.summary, generatedAt: new Date().toISOString(),
  };
  // Optional LLM coach note — generate() throws on the heuristic provider, so this no-ops offline.
  try {
    month.coachNote = (await generate('You are a concise, encouraging competitive-programming coach.',
      `Write TWO short sentences motivating this month's plan. Weekly themes: ${weeks.map((w) => w.theme).join('; ')}. Current topic coverage is ${coverage.summary.percent}%. No preamble.`,
      // The INTERACTIVE deadline. This runs inside GET /api/roadmap with a person waiting, but it
      // omitted timeoutMs and so inherited the 300 s BACKGROUND generation budget — a stalled
      // local model held the whole roadmap request open for five minutes to decorate it with two
      // sentences of encouragement. 20 s: a coach note that is not ready by then is not worth the
      // page load, and `catch` below already degrades it to null.
      { maxTokens: 160, temperature: 0.5, timeoutMs: 20_000 })).trim();
  } catch { month.coachNote = null; }
  await savePlan(userId, 'month', mk, month);
  return month;
}

async function buildWeek(userId: number, wk: string, month: any): Promise<any> {
  const entry = month.weeks.find((w: any) => w.period === wk) || month.weeks[0] || { theme: 'Consolidation', topics: [], targetSolves: 8 };
  // Contests that fall inside this ISO week, so the week can nudge timed practice.
  let contests: any[] = [];
  try {
    const all = await getUpcomingContests(60);
    contests = all.filter((c) => isoWeekKey(new Date(c.startsAt)) === wk)
      .slice(0, 4).map((c) => ({ platform: c.platform, name: c.name, url: c.url, startsAt: c.startsAt }));
  } catch { /* ignore */ }
  const week = { period: wk, month: month.period, theme: entry.theme, topics: entry.topics, targetSolves: entry.targetSolves, contests, generatedAt: new Date().toISOString() };
  await savePlan(userId, 'week', wk, week);
  return week;
}

async function getOrBuildMonth(userId: number, mk: string, force = false): Promise<any> {
  if (!force) { const p = await loadPlan(userId, 'month', mk); if (p) return p; }
  // A normal first-build is deterministic; an explicit regenerate (force) reshuffles.
  return buildMonth(userId, mk, force);
}
async function getOrBuildWeek(userId: number, wk: string, month: any, force = false): Promise<any> {
  if (!force) { const p = await loadPlan(userId, 'week', wk); if (p) return p; }
  return buildWeek(userId, wk, month);
}

export const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

/**
 * The full visible hierarchy: a month, its active week, and today's derived focus.
 *
 * `period` (YYYY-MM) makes PAST plans reachable. Previously the month/week keys were derived
 * from `new Date()` unconditionally, so every persisted row for an earlier period was
 * write-only data the user could never see again. A past period is only ever LOADED, never
 * built: fabricating a plan for a month that has already happened would invent a history the
 * user never had — hence `{ exists:false }` instead.
 */
export async function getRoadmap(userId: number, opts: { force?: boolean; period?: string } = {}) {
  const now = new Date();
  const currentMk = monthKey(now);
  const mk = opts.period && MONTH_RE.test(opts.period) ? opts.period : currentMk;
  const isCurrent = mk === currentMk;

  if (!isCurrent) {
    const month = await loadPlan(userId, 'month', mk);
    if (!month) return { exists: false as const, period: mk, isCurrent: false as const };
    // Weeks of a past month are shown from whatever was actually persisted for them.
    const weekKeys = weeksOfMonth(mk);
    const weeks = await Promise.all(weekKeys.map(async (wk) => ({ period: wk, plan: await loadPlan(userId, 'week', wk) })));
    return {
      exists: true as const, isCurrent: false as const, period: mk,
      month, weeks: weeks.filter((w) => w.plan).map((w) => w.plan),
      plannedWeekKeys: weekKeys,
      coverage: month.coverage,
      versions: await getPlanVersions(userId, 'month', mk).catch(() => []),
    };
  }

  const month = await getOrBuildMonth(userId, mk, opts.force);
  const wk = isoWeekKey(now);
  const week = await getOrBuildWeek(userId, wk, month, opts.force);
  // Archived versions belong on the CURRENT period above all others. savePlan only ever
  // writes plans for the current period, so the current month is the only one that can
  // accumulate versions at all — yet this branch used to omit them while the past-period
  // branch (which can never have any) returned them. The archive existed for exactly one
  // action, POST /api/roadmap/regenerate, and that action returns this object, so the
  // "a regenerate is non-destructive and an earlier plan stays inspectable" promise had no
  // inspection path. Regenerating rewrites the active week too, hence both lists.
  const [versions, activeWeekVersions] = await Promise.all([
    getPlanVersions(userId, 'month', mk).catch(() => []),
    getPlanVersions(userId, 'week', wk).catch(() => []),
  ]);
  return {
    exists: true as const, isCurrent: true as const, period: mk,
    month, activeWeekKey: wk, activeWeek: week,
    today: { focus: (week.topics && week.topics[0]) || null },
    coverage: month.coverage,
    versions, activeWeekVersions,
  };
}

/** Every period this user has a persisted plan for — the index for browsing plan history. */
export async function getRoadmapHistory(userId: number) {
  const r = await query<{ kind: string; period: string; payload: any; updated_at: string }>(
    'select kind, period, payload, updated_at from plans where user_id=$1 order by period desc', [userId]);
  const months: any[] = []; const weeks: any[] = [];
  for (const row of r.rows) {
    const p = parsePayload(row.payload) ?? {};
    const updatedAt = new Date(row.updated_at).toISOString();
    if (row.kind === 'month') {
      months.push({
        period: row.period, updatedAt,
        targetSolves: p.goal?.targetSolves ?? null,
        coverage: p.coverage ?? null,
        weeks: Array.isArray(p.weeks) ? p.weeks.length : 0,
      });
    } else if (row.kind === 'week') {
      weeks.push({ period: row.period, theme: p.theme ?? null, updatedAt, month: p.month ?? null, targetSolves: p.targetSolves ?? null });
    }
  }
  const currentMonth = monthKey(new Date());
  return { months, weeks, currentMonth, currentWeek: isoWeekKey(new Date()) };
}

// ── Actuals: what the user ACTUALLY did, per day ─────────────────────────────
const DATE_RE = /^\d{4}-\d\d-\d\d$/;
const MAX_RANGE_DAYS = 366;
const MASTER_LABEL = new Map(MASTER_TOPICS.map((t) => [t.slug, t.label]));

export interface DayActuals {
  date: string;
  solved: number;
  submissions: number;
  byPlatform: Record<string, { solved: number; submissions: number }>;
  topics: { slug: string; label: string; solved: number }[];
  problems: { platform: string; id: string; name: string | null; url: string | null; verdict: string; rating: number | null }[];
}

/** Clamp a from/to pair into a valid, bounded UTC range. */
export function normalizeRange(from?: string, to?: string): { from: string; to: string } {
  const today = new Date().toISOString().slice(0, 10);
  let end = to && DATE_RE.test(to) ? to : today;
  let start = from && DATE_RE.test(from) ? from : new Date(Date.parse(`${end}T00:00:00Z`) - 29 * 86_400_000).toISOString().slice(0, 10);
  if (start > end) [start, end] = [end, start];
  // Cap the span so a hostile ?from=1970-01-01 can't scan the whole table.
  const span = Math.round((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000) + 1;
  if (span > MAX_RANGE_DAYS) start = new Date(Date.parse(`${end}T00:00:00Z`) - (MAX_RANGE_DAYS - 1) * 86_400_000).toISOString().slice(0, 10);
  return { from: start, to: end };
}

/**
 * Per-day ground truth from the submissions table: what was solved, on which platform, in
 * which topics, and the actual problem list. This is what makes a past day or week
 * inspectable — the plan says what was intended, this says what happened.
 */
export async function getActuals(userId: number, fromRaw?: string, toRaw?: string): Promise<{ from: string; to: string; days: DayActuals[]; totals: { solved: number; submissions: number; activeDays: number } }> {
  const { from, to } = normalizeRange(fromRaw, toRaw);
  const startTs = new Date(`${from}T00:00:00.000Z`);
  const endTs = new Date(Date.parse(`${to}T00:00:00.000Z`) + 86_400_000); // exclusive upper bound

  const res = await query<{ d: string; platform: string; pid: string; verdict: string; name: string | null; url: string | null; rating: number | null; tags: string | null }>(
    `select ${D.dateStr('s.submitted_at')} as d, s.platform as platform, s.platform_problem_id as pid,
            s.verdict as verdict, p.name as name, p.url as url, p.rating as rating,
            ${D.asText('p.tags')} as tags
       from submissions s
       left join problems p on p.platform=s.platform and p.platform_problem_id=s.platform_problem_id
      where s.user_id=$1 and s.submitted_at >= $2 and s.submitted_at < $3
      order by s.submitted_at asc`,
    [userId, startTs, endTs],
  );

  const byDate = new Map<string, DayActuals & { _solvedKeys: Set<string>; _topics: Map<string, Set<string>>; _seen: Map<string, DayActuals['problems'][number]> }>();
  for (const r of res.rows) {
    const d = r.d;
    let day = byDate.get(d);
    if (!day) {
      day = { date: d, solved: 0, submissions: 0, byPlatform: {}, topics: [], problems: [], _solvedKeys: new Set(), _topics: new Map(), _seen: new Map() } as any;
      byDate.set(d, day!);
    }
    const key = `${r.platform}:${r.pid}`;
    const ok = r.verdict === 'OK';
    day!.submissions++;
    const bp = day!.byPlatform[r.platform] ?? (day!.byPlatform[r.platform] = { solved: 0, submissions: 0 });
    bp.submissions++;
    if (ok && !day!._solvedKeys.has(key)) {
      day!._solvedKeys.add(key); day!.solved++; bp.solved++;
      let tags: string[] = [];
      try { const p = r.tags ? JSON.parse(r.tags) : []; if (Array.isArray(p)) tags = p.map(String); } catch { /* tagless */ }
      for (const slug of new Set(tags.map((t) => canonicalTag(t)))) {
        const set = day!._topics.get(slug) ?? new Set<string>();
        set.add(key); day!._topics.set(slug, set);
      }
    }
    // One row per PROBLEM per day; an AC anywhere in the day wins over a failed try.
    const prev = day!._seen.get(key);
    if (!prev) day!._seen.set(key, { platform: r.platform, id: r.pid, name: r.name, url: r.url, verdict: r.verdict, rating: r.rating });
    else if (ok) prev.verdict = 'OK';
  }

  const days = [...byDate.values()]
    .map((d) => {
      d.problems = [...d._seen.values()];
      d.topics = [...d._topics.entries()]
        .map(([slug, set]) => ({ slug, label: MASTER_LABEL.get(slug) ?? slug.replace(/-/g, ' '), solved: set.size }))
        .sort((a, b) => b.solved - a.solved);
      const { _solvedKeys, _topics, _seen, ...clean } = d as any;
      return clean as DayActuals;
    })
    .sort((a, b) => a.date.localeCompare(b.date));

  return {
    from, to, days,
    totals: {
      solved: days.reduce((s, d) => s + d.solved, 0),
      submissions: days.reduce((s, d) => s + d.submissions, 0),
      activeDays: days.length,
    },
  };
}

/** Actuals for exactly one day (used by the daily plan when inspecting a past date). */
export async function getDayActuals(userId: number, date: string): Promise<DayActuals> {
  const { days } = await getActuals(userId, date, date);
  return days[0] ?? { date, solved: 0, submissions: 0, byPlatform: {}, topics: [], problems: [] };
}

/**
 * EVERYTHING the user did on one calendar day — not just submissions but the learning
 * surfaces too (lessons completed, labs solved, quiz and practice attempts). This is what
 * makes a past roadmap day clickable: the plan records what was intended, this records what
 * actually happened, across every part of the app that logs a timestamp.
 *
 * Each auxiliary query is individually fault-tolerant: a missing/empty optional table must
 * degrade that ONE section to empty, never blow up the whole day view.
 */
export interface DayDetail extends DayActuals {
  lessons: { id: number; title: string; slug: string; track: string | null; at: string | null }[];
  labs: { id: number; title: string; category: string | null; difficulty: string | null; points: number | null; at: string | null }[];
  quizzes: { id: number; quizId: number | null; title: string | null; score: number | null; total: number | null; at: string | null }[];
  practice: { attempts: number; correct: number };
  totals: { solved: number; submissions: number; lessons: number; labs: number; quizzes: number; practiceAttempts: number };
  isEmpty: boolean;
}

export async function getDayDetail(userId: number, dateRaw: string): Promise<DayDetail> {
  const date = DATE_RE.test(dateRaw) ? dateRaw : new Date().toISOString().slice(0, 10);
  const start = new Date(`${date}T00:00:00.000Z`);
  const end = new Date(Date.parse(`${date}T00:00:00.000Z`) + 86_400_000);
  const win = [userId, start, end];

  const [actuals, lessonRes, labRes, quizRes, practiceRes] = await Promise.all([
    getDayActuals(userId, date),
    query<{ id: number; title: string; slug: string; track: string | null; completed_at: string | null }>(
      `select l.id as id, l.title as title, l.slug as slug, t.title as track, lp.completed_at as completed_at
         from lesson_progress lp
         join lessons l on l.id = lp.lesson_id
         left join tracks t on t.id = l.track_id
        where lp.user_id=$1 and lp.completed_at >= $2 and lp.completed_at < $3
        order by lp.completed_at asc`, win).catch(() => ({ rows: [] as any[] })),
    query<{ id: number; title: string; category: string | null; difficulty: string | null; points: number | null; solved_at: string | null }>(
      `select lb.id as id, lb.title as title, lb.category as category, lb.difficulty as difficulty,
              lb.points as points, ls.solved_at as solved_at
         from lab_solves ls
         join labs lb on lb.id = ls.lab_id
        where ls.user_id=$1 and ls.solved_at >= $2 and ls.solved_at < $3
        order by ls.solved_at asc`, win).catch(() => ({ rows: [] as any[] })),
    query<{ id: number; quiz_id: number | null; title: string | null; score: number | null; total: number | null; taken_at: string | null }>(
      `select qa.id as id, qa.quiz_id as quiz_id, q.title as title, qa.score as score,
              qa.total as total, qa.taken_at as taken_at
         from quiz_attempts qa
         left join quizzes q on q.id = qa.quiz_id
        where qa.user_id=$1 and qa.taken_at >= $2 and qa.taken_at < $3
        order by qa.taken_at asc`, win).catch(() => ({ rows: [] as any[] })),
    query<{ attempts: number; correct: number }>(
      `select count(*) as attempts,
              sum(case when correct then 1 else 0 end) as correct
         from practice_attempts
        where user_id=$1 and at >= $2 and at < $3`, win).catch(() => ({ rows: [] as any[] })),
  ]);

  const iso = (v: string | null) => (v ? new Date(v).toISOString() : null);
  const lessons = lessonRes.rows.map((r) => ({ id: Number(r.id), title: r.title, slug: r.slug, track: r.track, at: iso(r.completed_at) }));
  const labs = labRes.rows.map((r) => ({ id: Number(r.id), title: r.title, category: r.category, difficulty: r.difficulty, points: r.points == null ? null : Number(r.points), at: iso(r.solved_at) }));
  const quizzes = quizRes.rows.map((r) => ({ id: Number(r.id), quizId: r.quiz_id == null ? null : Number(r.quiz_id), title: r.title, score: r.score == null ? null : Number(r.score), total: r.total == null ? null : Number(r.total), at: iso(r.taken_at) }));
  const practice = { attempts: Number(practiceRes.rows[0]?.attempts ?? 0), correct: Number(practiceRes.rows[0]?.correct ?? 0) };

  const totals = {
    solved: actuals.solved, submissions: actuals.submissions,
    lessons: lessons.length, labs: labs.length, quizzes: quizzes.length,
    practiceAttempts: practice.attempts,
  };
  return {
    ...actuals, lessons, labs, quizzes, practice, totals,
    isEmpty: Object.values(totals).every((n) => n === 0),
  };
}

/** Canonical topic slugs the ACTIVE week is themed around — used to derive the daily focus. */
export async function activeWeekTopicSlugs(userId: number): Promise<string[]> {
  // Always the CURRENT period, so this reads the active-week branch of the return union.
  try { const r: any = await getRoadmap(userId); return (r.activeWeek?.topics || []).map((t: any) => t.slug); }
  catch { return []; }
}

/**
 * Post-mortem over the last N rated contests (not just one) — trend, gains/drops, average and
 * net delta, volatility, best/worst rounds, participation cadence, and a coverage-driven focus,
 * with an honest LLM coaching note. This feeds improvement back into the roadmap.
 */
export async function getPostmortem(userId: number, limit?: number) {
  // No explicit limit → the user's configured contest count (was hardcoded 8), so this and
  // /api/contests/analysis cover the same window.
  const n = limit ?? await getSetting('analysisContestCount').catch(() => 8);
  const r = await query<{ platform: string; contest_name: string; rating: number; delta: number; place: number; occurred_at: string }>(
    'select platform, contest_name, rating, delta, place, occurred_at from rating_history where user_id=$1 order by occurred_at desc limit $2', [userId, n]);
  if (!r.rows.length) return { hasContest: false as const };
  const list = r.rows.map((c) => ({ platform: c.platform, name: c.contest_name, rating: c.rating, delta: c.delta == null ? null : Number(c.delta), place: c.place, at: new Date(c.occurred_at).toISOString() }));
  const deltas = list.map((l) => l.delta).filter((d): d is number => d != null);
  const gains = deltas.filter((d) => d > 0).length;
  const drops = deltas.filter((d) => d < 0).length;
  const avgDelta = deltas.length ? Math.round(deltas.reduce((s, d) => s + d, 0) / deltas.length) : 0;
  const rated = list.filter((l) => l.delta != null);
  const best = rated.slice().sort((a, b) => (b.delta! - a.delta!))[0] || null;
  const worst = rated.slice().sort((a, b) => (a.delta! - b.delta!))[0] || null;
  const currentRating = list[0].rating;
  const oldestRating = list[list.length - 1].rating;
  const netChange = (currentRating != null && oldestRating != null) ? Number(currentRating) - Number(oldestRating) : null;
  const trend = netChange == null ? 'flat' : netChange > 20 ? 'up' : netChange < -20 ? 'down' : 'flat';
  const variance = deltas.length ? deltas.reduce((s, d) => s + (d - avgDelta) ** 2, 0) / deltas.length : 0;
  const volatility = Math.round(Math.sqrt(variance));
  const spanDays = list.length > 1 ? Math.round((new Date(list[0].at).getTime() - new Date(list[list.length - 1].at).getTime()) / 86400000) : 0;

  const cov = await getCoverage(userId);
  const suggest = cov.topics.filter((t) => t.status === 'weak' || t.status === 'untouched').slice(0, 4).map((t) => ({ slug: t.slug, label: t.label, status: t.status }));

  let note: string | null = null;
  try {
    note = (await generate('You are an honest, concise competitive-programming coach.',
      `Give a 2-3 sentence constructive takeaway for a contestant's last ${list.length} rated contests: current rating ${currentRating}, net change ${netChange}, ${gains} gains / ${drops} drops, average delta ${avgDelta}, volatility ${volatility} (higher = inconsistent). They should focus next on: ${suggest.map((s) => s.label).join(', ')}. Be honest about whether they're improving, stagnating, or sliding. No preamble.`,
      // Interactive, same as the coach note above — see the comment there.
      { maxTokens: 180, temperature: 0.5, timeoutMs: 20_000 })).trim();
  } catch { note = null; }

  return {
    hasContest: true as const,
    stats: { count: list.length, rated: rated.length, gains, drops, avgDelta, netChange, currentRating, trend, volatility, spanDays },
    best, worst, list, suggest, note,
    summary: `${list.length} recent contest${list.length > 1 ? 's' : ''} · ${gains} up / ${drops} down · avg ${avgDelta >= 0 ? '+' : ''}${avgDelta}${netChange != null ? ` · net ${netChange >= 0 ? '+' : ''}${netChange}` : ''}`,
  };
}
