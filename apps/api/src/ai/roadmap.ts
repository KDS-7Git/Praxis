/**
 * Hierarchical adaptive planning: a monthly roadmap → weekly plans → a daily track that is
 * DERIVED from the active week (see getDailyPlan). Every level is persisted (table `plans`)
 * so it is stable across the period and fully visible to the user. Heuristic by default
 * (works offline); an LLM coach-note is layered on when a real provider is configured.
 */
import { query } from '../db.js';
import { upsert } from '../dialect.js';
import { getCoverage } from './topics.js';
import { generate } from './provider.js';
import { getUpcomingContests } from '../contests/service.js';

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
async function savePlan(userId: number, kind: string, period: string, payload: any): Promise<void> {
  await query(
    `insert into plans (user_id, kind, period, payload, updated_at) values ($1,$2,$3,$4,now())
     ${upsert('user_id, kind, period', 'payload=excluded.payload, updated_at=now()', 'payload=values(payload), updated_at=now()')}`,
    [userId, kind, period, JSON.stringify(payload)]);
}

// Fisher-Yates shuffle (Math.random is fine here — normal request handler, not a workflow).
function shuffle<T>(a: T[]): T[] { const r = a.slice(); for (let i = r.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [r[i], r[j]] = [r[j], r[i]]; } return r; }

// ── builders ──
async function buildMonth(userId: number, mk: string, vary = false): Promise<any> {
  const coverage = await getCoverage(userId);
  const rank: Record<string, number> = { weak: 0, untouched: 1, learning: 2, strong: 3 };
  // Attack weak first, then untouched gaps, then shore up learning topics. On a regenerate
  // (`vary`) we shuffle WITHIN each status tier so the plan visibly reshuffles while keeping
  // the same sensible priority order (weak → untouched → learning).
  const base = coverage.topics.filter((t) => t.status !== 'strong');
  const pool = vary
    ? (['weak', 'untouched', 'learning'] as const).flatMap((st) => shuffle(base.filter((t) => t.status === st)))
    : base.sort((a, b) => (rank[a.status] - rank[b.status]) || (a.solved - b.solved));
  const weekKeys = weeksOfMonth(mk);
  const perWeek = Math.max(2, Math.ceil(pool.length / Math.max(1, weekKeys.length)));
  const weeks = weekKeys.map((wk, i) => {
    const topics = pool.slice(i * perWeek, i * perWeek + perWeek).map((t) => ({ slug: t.slug, label: t.label, status: t.status }));
    return { period: wk, theme: topics[0]?.label || 'Consolidation & mixed practice', topics, targetSolves: Math.max(4, topics.length * 4) };
  });
  const targetCoverage = Math.min(100, coverage.summary.percent + 12);
  const month: any = {
    period: mk,
    goal: {
      targetCoverage, fromCoverage: coverage.summary.percent,
      targetSolves: weeks.reduce((s, w) => s + w.targetSolves, 0),
      note: `Clear weak & untouched topics to lift coverage from ${coverage.summary.percent}% toward ${targetCoverage}%.`,
    },
    weeks, coverage: coverage.summary, generatedAt: new Date().toISOString(),
  };
  // Optional LLM coach note — generate() throws on the heuristic provider, so this no-ops offline.
  try {
    month.coachNote = (await generate('You are a concise, encouraging competitive-programming coach.',
      `Write TWO short sentences motivating this month's plan. Weekly themes: ${weeks.map((w) => w.theme).join('; ')}. Current topic coverage is ${coverage.summary.percent}%. No preamble.`,
      { maxTokens: 160, temperature: 0.5 })).trim();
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

/** The full visible hierarchy: this month, the active week, and today's derived focus. */
export async function getRoadmap(userId: number, opts: { force?: boolean } = {}) {
  const now = new Date();
  const mk = monthKey(now);
  const month = await getOrBuildMonth(userId, mk, opts.force);
  const wk = isoWeekKey(now);
  const week = await getOrBuildWeek(userId, wk, month, opts.force);
  return {
    month, activeWeekKey: wk, activeWeek: week,
    today: { focus: (week.topics && week.topics[0]) || null },
    coverage: month.coverage,
  };
}

/** Canonical topic slugs the ACTIVE week is themed around — used to derive the daily focus. */
export async function activeWeekTopicSlugs(userId: number): Promise<string[]> {
  try { const r = await getRoadmap(userId); return (r.activeWeek?.topics || []).map((t: any) => t.slug); }
  catch { return []; }
}

/**
 * Post-mortem over the last N rated contests (not just one) — trend, gains/drops, average and
 * net delta, volatility, best/worst rounds, participation cadence, and a coverage-driven focus,
 * with an honest LLM coaching note. This feeds improvement back into the roadmap.
 */
export async function getPostmortem(userId: number, limit = 8) {
  const r = await query<{ platform: string; contest_name: string; rating: number; delta: number; place: number; occurred_at: string }>(
    'select platform, contest_name, rating, delta, place, occurred_at from rating_history where user_id=$1 order by occurred_at desc limit $2', [userId, limit]);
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
      { maxTokens: 180, temperature: 0.5 })).trim();
  } catch { note = null; }

  return {
    hasContest: true as const,
    stats: { count: list.length, rated: rated.length, gains, drops, avgDelta, netChange, currentRating, trend, volatility, spanDays },
    best, worst, list, suggest, note,
    summary: `${list.length} recent contest${list.length > 1 ? 's' : ''} · ${gains} up / ${drops} down · avg ${avgDelta >= 0 ? '+' : ''}${avgDelta}${netChange != null ? ` · net ${netChange >= 0 ? '+' : ''}${netChange}` : ''}`,
  };
}
