import { query } from '../db.js';
import { D } from '../dialect.js';
import { contestKey, isSyntheticContestId } from '../integrations/contest-sources.js';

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
 * sources (per-platform adapters + aggregators) so the same contest reported by two sources
 * appears once. `platform` filters to one platform.
 *
 * The dedupe key is platform + start-to-the-minute + NORMALIZED NAME. It used to omit the
 * name, which does not identify a contest at all: Codeforces Div. 1 and Div. 2 always start
 * in the same minute and CTFs cluster at 00:00 UTC, so the radar silently deleted one of
 * every such pair — a Div. 2 competitor's round and about half the CTF calendar.
 *
 * When two rows DO collide (the same real contest stored twice because the platform adapter
 * used the native id '2249' while an aggregator minted shortId(url) '16fc9df11658' — they
 * upsert on (platform, contest_id), so they never merge at write time) we keep the row whose
 * id came from the platform, then fall back to the lexically smallest id. Ordering carries an
 * explicit tiebreak so the survivor and its position no longer vary between requests.
 */
export async function getUpcomingContests(limit = 40, platform?: string): Promise<ContestRow[]> {
  const params: any[] = [];
  let where = `phase='BEFORE' and starts_at > now()`;
  if (platform) { params.push(platform); where += ` and platform=$${params.length}`; }
  const res = await query(
    `select platform, contest_id, name, url, starts_at, duration_min
       from contests where ${where}
       order by starts_at asc, platform asc, name asc, contest_id asc limit 400`, params);
  const now = Date.now();
  const best = new Map<string, ContestRow>();
  for (const r of res.rows) {
    const startsAt = new Date(r.starts_at).toISOString();
    const key = contestKey(r.platform, startsAt, r.name);
    const row: ContestRow = {
      platform: r.platform, contestId: r.contest_id, name: r.name, url: r.url,
      startsAt, durationMin: r.duration_min, startsInMs: new Date(startsAt).getTime() - now,
    };
    const prev = best.get(key);
    if (!prev || preferContest(row, prev)) best.set(key, row);
  }
  return [...best.values()]
    .sort((a, b) =>
      a.startsAt.localeCompare(b.startsAt) || a.platform.localeCompare(b.platform) ||
      a.name.localeCompare(b.name) || a.contestId.localeCompare(b.contestId))
    .slice(0, limit);
}

/**
 * Which of two rows for the SAME real contest to surface. A native platform id is preferred
 * over one we minted, because it is the id every deep link and the platform adapter's own
 * upsert already uses; a synthetic md5 id links nowhere on the platform. Ties break on the
 * id itself so the choice is deterministic rather than row-order dependent. Also prefers a
 * row that actually carries a duration/url, so reconciling never loses detail.
 */
function preferContest(candidate: ContestRow, incumbent: ContestRow): boolean {
  const cSynth = isSyntheticContestId(candidate.contestId);
  const iSynth = isSyntheticContestId(incumbent.contestId);
  if (cSynth !== iSynth) return iSynth;
  const score = (c: ContestRow) => (c.durationMin != null ? 2 : 0) + (c.url ? 1 : 0);
  const ds = score(candidate) - score(incumbent);
  if (ds !== 0) return ds > 0;
  return candidate.contestId.localeCompare(incumbent.contestId) < 0;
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
