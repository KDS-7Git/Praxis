import { query } from '../db.js';
import { D } from '../dialect.js';

export interface ContestRow {
  platform: string;
  contestId: string;
  name: string;
  url: string | null;
  startsAt: string;
  durationMin: number | null;
  startsInMs: number;
}

/**
 * Upcoming contests across every tracked platform, soonest first. Deduplicated across
 * sources (per-platform adapters + aggregator) by platform + start time, so the same
 * contest reported by two sources appears once. `platform` filters to one platform.
 */
export async function getUpcomingContests(limit = 40, platform?: string): Promise<ContestRow[]> {
  const params: any[] = [];
  let where = `phase='BEFORE' and starts_at > now()`;
  if (platform) { params.push(platform); where += ` and platform=$${params.length}`; }
  const res = await query(
    `select platform, contest_id, name, url, starts_at, duration_min
       from contests where ${where} order by starts_at asc limit 400`, params);
  const now = Date.now();
  const seen = new Set<string>();
  const out: ContestRow[] = [];
  for (const r of res.rows) {
    const startsAt = new Date(r.starts_at).toISOString();
    const key = r.platform + '|' + startsAt.slice(0, 16); // platform + start-to-the-minute
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      platform: r.platform, contestId: r.contest_id, name: r.name, url: r.url,
      startsAt, durationMin: r.duration_min, startsInMs: new Date(startsAt).getTime() - now,
    });
    if (out.length >= limit) break;
  }
  return out;
}

// ── Contest coach: attended history + next contest + a virtual-contest pick ──
let cfListCache: { at: number; contests: { id: number; name: string; phase: string; startTimeSeconds: number }[] } | null = null;
async function cfFinishedContests(now: number): Promise<{ id: number; name: string; startTimeSeconds: number }[]> {
  if (cfListCache && now - cfListCache.at < 6 * 3600_000) return cfListCache.contests.filter((c) => c.phase === 'FINISHED');
  const res = await fetch('https://codeforces.com/api/contest.list', { headers: { 'User-Agent': 'Praxis/0.2' } });
  if (!res.ok) return [];
  const body = (await res.json()) as { status: string; result: { id: number; name: string; phase: string; startTimeSeconds: number }[] };
  if (body.status !== 'OK') return [];
  cfListCache = { at: now, contests: body.result };
  return body.result.filter((c) => c.phase === 'FINISHED');
}

/**
 * Timed-practice coach: how many rated contests the user did recently, the next contest to
 * attend on a platform they use, and a specific PAST Codeforces round (near their level, not
 * yet attempted) to run as a virtual contest — so timed practice keeps happening between rounds.
 */
export async function getContestCoach(userId: number, now = Date.now()) {
  const DAYS = 45;
  const recent = await query<{ platform: string; contest_name: string; rating: number; delta: number; occurred_at: string }>(
    `select platform, contest_name, rating, delta, occurred_at from rating_history
      where user_id=$1 and occurred_at > ${D.intervalAgo(DAYS, 'day')} order by occurred_at desc`, [userId]);
  const total = Number((await query<{ n: number }>('select count(*) as n from rating_history where user_id=$1', [userId])).rows[0].n);
  const accounts = (await query<{ platform: string; rating: number | null }>('select platform, rating from platform_accounts where user_id=$1', [userId])).rows;
  const userPlats = new Set(accounts.map((a) => a.platform));
  const cfRating = accounts.find((a) => a.platform === 'codeforces')?.rating ?? null;

  const upcoming = await getUpcomingContests(200);
  const next = upcoming.find((c) => userPlats.has(c.platform)) ?? upcoming[0] ?? null;

  let virtual: { platform: string; id: number; name: string; url: string; why: string } | null = null;
  if (userPlats.has('codeforces')) {
    try {
      const finished = await cfFinishedContests(now);
      const attended = new Set((await query<{ contest_name: string }>(
        `select contest_name from rating_history where user_id=$1 and platform='codeforces'`, [userId]))
        .rows.map((r) => (r.contest_name || '').toLowerCase()));
      const wantDiv = cfRating == null ? /div\.?\s*[234]/i : cfRating < 1600 ? /div\.?\s*[34]/i : cfRating < 2100 ? /div\.?\s*2/i : /div\.?\s*1/i;
      const pick = finished.find((c) => wantDiv.test(c.name) && !attended.has(c.name.toLowerCase()));
      if (pick) virtual = {
        platform: 'codeforces', id: pick.id, name: pick.name,
        url: `https://codeforces.com/contest/${pick.id}/virtual`,
        why: cfRating != null ? `A past round near your rating (${cfRating}) you haven't done — run it as a virtual contest under real timing.` : `A past round to run as a virtual contest under real timing.`,
      };
    } catch { /* CF unreachable → no virtual suggestion */ }
  }

  return {
    recent: {
      days: DAYS, count: recent.rows.length, total,
      list: recent.rows.map((r) => ({ platform: r.platform, name: r.contest_name, rating: r.rating, delta: r.delta, at: new Date(r.occurred_at).toISOString() })),
    },
    next: next ? { platform: next.platform, name: next.name, url: next.url, startsAt: next.startsAt, startsInMs: next.startsInMs } : null,
    virtual,
    encouragement: recent.rows.length === 0
      ? "You haven't done a rated contest in the last 45 days — jump into the next one, or warm up with a virtual round."
      : `${recent.rows.length} rated contest${recent.rows.length > 1 ? 's' : ''} in the last ${DAYS} days. Keep the streak — the next one is below.`,
  };
}
