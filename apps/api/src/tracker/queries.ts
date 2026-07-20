import { query } from '../db.js';
import { D } from '../dialect.js';
import { listPlatforms, type PlatformAccount } from '../users/service.js';
import { canonicalTag } from '../ai/problemsets.js';

/** activity_days.day (a plain date column) formatted as YYYY-MM-DD. */
const DAY_STR = D.dialect === 'pg' ? `to_char(day,'YYYY-MM-DD')` : `date_format(day,'%Y-%m-%d')`;

export interface Overview {
  totalSubmissions: number;
  solvedCount: number;
  acceptanceRate: number;
  activeDays: number;
  currentStreak: number;
  longestStreak: number;
  platforms: PlatformAccount[];
}

export async function getOverview(userId: number, includeLabs = false): Promise<Overview> {
  // Coding dashboard excludes cyber labs by default so DSA/CP activity isn't mixed
  // with the Cyber Range (which tracks its own streak). Opt in with includeLabs.
  const noLab = includeLabs ? '' : ` and platform <> 'lab'`;
  const totals = await query<{ total: number; accepted: number }>(
    `select count(*) as total,
            sum(case when verdict='OK' then 1 else 0 end) as accepted
       from submissions where user_id=$1${noLab}`,
    [userId],
  );
  const t = totals.rows[0];
  const total = Number(t.total), accepted = Number(t.accepted);

  // Solved count, per platform, from stored submission rows (distinct accepted
  // problems). These rows may be capped (LeetCode's public list is ~20), so we
  // back each platform with its authoritative solved_count when the platform
  // reports one (cookie-free on LeetCode via submitStatsGlobal) — same Math.max
  // backstop pattern used below for totalSubmissions.
  const perPlatSolved = await query<{ platform: string; solved: number }>(
    `select platform, count(distinct case when verdict='OK' then platform_problem_id end) as solved
       from submissions where user_id=$1${noLab} group by platform`, [userId]);
  const authSolved = await query<{ platform: string; solved_count: number | null }>(
    `select platform, solved_count from platform_accounts where user_id=$1${noLab}`, [userId]);
  const solvedByPlat = new Map(perPlatSolved.rows.map((r) => [r.platform, Number(r.solved)]));
  for (const r of authSolved.rows) {
    if (r.solved_count == null) continue;
    solvedByPlat.set(r.platform, Math.max(solvedByPlat.get(r.platform) ?? 0, Number(r.solved_count)));
  }
  const solved = [...solvedByPlat.values()].reduce((s, n) => s + n, 0);

  // Per-platform submission totals from calendar APIs (full history) vs stored rows
  // (may be capped, e.g. LeetCode without a cookie) — count whichever saw more.
  const perPlat = await query<{ platform: string; total: number }>(
    `select platform, count(*) as total from submissions where user_id=$1${noLab} group by platform`, [userId]);
  const perPlatAct = await query<{ platform: string; total: number }>(
    `select platform, sum(cnt) as total from activity_days where user_id=$1 group by platform`, [userId]);
  const rowTot = new Map(perPlat.rows.map((r) => [r.platform, Number(r.total)]));
  for (const r of perPlatAct.rows) {
    rowTot.set(r.platform, Math.max(rowTot.get(r.platform) ?? 0, Number(r.total)));
  }
  const mergedTotal = [...rowTot.values()].reduce((s, n) => s + n, 0);

  // Active days & streaks: union of submission days and calendar-API days.
  const days = await query<{ d: string }>(
    `select d from (
       select distinct ${D.dateStr('submitted_at')} as d from submissions where user_id=$1${noLab}
       union
       select ${DAY_STR} as d from activity_days where user_id=$1 and cnt > 0
     ) t order by d`,
    [userId],
  );
  const dayList = days.rows.map((r) => r.d);
  const { current, longest } = computeStreaks(dayList);

  return {
    totalSubmissions: mergedTotal,
    solvedCount: solved,
    acceptanceRate: total ? Math.round((accepted / total) * 1000) / 10 : 0,
    activeDays: dayList.length,
    currentStreak: current,
    longestStreak: longest,
    platforms: await listPlatforms(userId),
  };
}

function computeStreaks(sortedDays: string[]): { current: number; longest: number } {
  if (sortedDays.length === 0) return { current: 0, longest: 0 };
  const set = new Set(sortedDays);
  const DAY = 86_400_000;
  const toDate = (s: string) => new Date(s + 'T00:00:00Z').getTime();
  let longest = 1, run = 1;
  for (let i = 1; i < sortedDays.length; i++) {
    if (toDate(sortedDays[i]) - toDate(sortedDays[i - 1]) === DAY) run++;
    else run = 1;
    if (run > longest) longest = run;
  }
  const todayMs = new Date(new Date().toISOString().slice(0, 10) + 'T00:00:00Z').getTime();
  const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  let cursor = todayMs;
  if (!set.has(iso(cursor))) cursor -= DAY;
  let current = 0;
  while (set.has(iso(cursor))) { current++; cursor -= DAY; }
  return { current, longest };
}

// `solved` is null when the day's data comes only from a platform's calendar API
// (submission counts without verdicts, e.g. LeetCode/GfG without a session cookie) —
// the number solved that day is genuinely unknown, which is different from zero.
export interface HeatCell { date: string; count: number; solved: number | null; byPlatform: Record<string, { count: number; solved: number | null }>; }
export interface HeatmapResult { cells: HeatCell[]; years: number[]; range: { year?: number; days?: number }; }

/**
 * Activity heatmap for a time range: {days: N} (default 365) or {year: YYYY}.
 * `platform: 'lab'` gives the Cyber Range its own activity view; otherwise cyber
 * labs are excluded unless `includeLabs` is set (kept out of the coding dashboard).
 */
export async function getHeatmap(userId: number, opts: { year?: number; days?: number; includeLabs?: boolean; platform?: string } = {}): Promise<HeatmapResult> {
  let where: string, actWhere: string; const params: unknown[] = [userId];
  let platFilter = '';
  if (opts.platform) { params.push(opts.platform); platFilter = ` and platform = $${params.length}`; }
  // Coding heatmap excludes cyber labs by default (kept in the Cyber Range instead);
  // an explicit platform filter (e.g. the cyber view) overrides that exclusion.
  const noLab = (opts.includeLabs || opts.platform) ? '' : ` and platform <> 'lab'`;
  if (opts.year) {
    params.push(`${opts.year}-01-01T00:00:00Z`, `${opts.year + 1}-01-01T00:00:00Z`);
    where = `user_id=$1 and submitted_at >= $${params.length - 1} and submitted_at < $${params.length}${noLab}${platFilter}`;
    actWhere = `user_id=$1 and day >= $${params.length - 1} and day < $${params.length}${platFilter}`;
  } else {
    where = `user_id=$1 and submitted_at >= ${D.intervalAgo(opts.days ?? 371, 'day')}${noLab}${platFilter}`;
    actWhere = `user_id=$1 and day >= ${D.intervalAgo(opts.days ?? 371, 'day')}${platFilter}`;
  }
  const res = await query<{ d: string; platform: string; count: number; solved: number }>(
    `select ${D.dateStr('submitted_at')} as d, platform, count(*) as count,
            sum(case when verdict='OK' then 1 else 0 end) as solved
       from submissions where ${where} group by d, platform order by d`, params);
  const act = await query<{ d: string; platform: string; cnt: number }>(
    `select ${DAY_STR} as d, platform, cnt from activity_days where ${actWhere}`, params);
  const byDate = new Map<string, HeatCell>();
  const cellFor = (d: string) => {
    let cell = byDate.get(d);
    if (!cell) { cell = { date: d, count: 0, solved: 0, byPlatform: {} }; byDate.set(d, cell); }
    return cell;
  };
  for (const r of res.rows) {
    cellFor(r.d).byPlatform[r.platform] = { count: Number(r.count), solved: Number(r.solved) };
  }
  // Calendar APIs cover the full history while stored rows may be capped — per
  // platform+day keep whichever source saw more (they describe the same activity).
  // A calendar-only day has no per-submission verdicts, so its solved count is
  // unknown (null), not zero.
  for (const r of act.rows) {
    const cell = cellFor(r.d), c = Number(r.cnt);
    const cur = cell.byPlatform[r.platform];
    if (!cur) cell.byPlatform[r.platform] = { count: c, solved: null };
    else cur.count = Math.max(cur.count, c);
  }
  for (const cell of byDate.values()) {
    let count = 0, solved = 0, anySolvedKnown = false;
    for (const v of Object.values(cell.byPlatform)) {
      count += v.count;
      if (v.solved != null) { solved += v.solved; anySolvedKnown = true; }
    }
    cell.count = count;
    cell.solved = anySolvedKnown ? solved : null; // null → solved count unknown for this day
  }
  const yrs = await query<{ y: number }>(
    `select distinct y from (
       select ${D.year('submitted_at')} as y from submissions where user_id=$1
       union
       select ${D.year('day')} as y from activity_days where user_id=$1
     ) t order by y desc`, [userId]);
  const cells = [...byDate.values()].sort((a, b) => (a.date < b.date ? -1 : 1));
  return { cells, years: yrs.rows.map((r) => Number(r.y)), range: opts };
}

/** Rating history grouped by platform (each platform is its own series). */
export async function getRatingHistory(userId: number): Promise<Record<string, any[]>> {
  const res = await query(
    `select platform, contest_id, contest_name, rating, delta, place, occurred_at
       from rating_history where user_id=$1 order by occurred_at`,
    [userId],
  );
  const byPlatform: Record<string, any[]> = {};
  for (const r of res.rows) {
    (byPlatform[r.platform] ??= []).push({
      contestId: r.contest_id, contestName: r.contest_name, rating: r.rating,
      delta: r.delta, rank: r.place, occurredAt: new Date(r.occurred_at).toISOString(),
    });
  }
  return byPlatform;
}

/**
 * Solved-per-topic for the dashboard chart, in the SAME canonical space as coverage and the
 * mentor. It used to read mastery.topic raw, so while getCoverage merged `greedy`/`Greedy` the
 * dashboard drew them as two separate, weaker-looking topics — the two surfaces disagreed about
 * the same user. Merging here (rather than only in the query's ORDER BY) is also why the limit
 * must be applied AFTER folding: the top-N of the raw rows is not the top-N of the real topics.
 */
export async function getTagBreakdown(userId: number, limit = 16) {
  const res = await query<{ topic: string; solved: number; score: number }>(
    `select topic, solved, score from mastery where user_id=$1`, [userId],
  );
  const byCanon = new Map<string, { solved: number; score: number }>();
  for (const r of res.rows) {
    const canon = canonicalTag(r.topic);
    if (!canon) continue;
    const cur = byCanon.get(canon) ?? { solved: 0, score: 0 };
    cur.solved += Number(r.solved);
    cur.score = Math.max(cur.score, Number(r.score));
    byCanon.set(canon, cur);
  }
  return [...byCanon]
    .map(([tag, v]) => ({ tag, solved: v.solved, score: Math.round(v.score * 100) / 100 }))
    .sort((a, b) => b.solved - a.solved)
    .slice(0, limit);
}

export async function getRecentSubmissions(userId: number, limit = 15) {
  const res = await query(
    `select s.platform, s.platform_problem_id, p.name, p.rating, p.url, s.verdict, s.language, s.submitted_at
       from submissions s
       left join problems p on p.platform=s.platform and p.platform_problem_id=s.platform_problem_id
      where s.user_id=$1 order by s.submitted_at desc limit $2`,
    [userId, limit],
  );
  return res.rows.map((r) => ({
    platform: r.platform, problemId: r.platform_problem_id, name: r.name, rating: r.rating,
    url: r.url, verdict: r.verdict, language: r.language,
    submittedAt: new Date(r.submitted_at).toISOString(),
  }));
}
