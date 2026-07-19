import { query } from '../db.js';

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
