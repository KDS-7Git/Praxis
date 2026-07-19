import { createHash } from 'node:crypto';
import { config } from '../config.js';
import type { UpcomingContest } from './adapter.js';

const UA = { 'User-Agent': 'Praxis/0.2 (self-hosted dashboard)' };
const shortId = (s: string) => createHash('md5').update(s).digest('hex').slice(0, 12);

/** Normalize a host/site label to a short platform key used across the app. */
function platformKey(hostOrSite: string): string {
  const s = hostOrSite.toLowerCase();
  const map: Record<string, string> = {
    'codeforces.com': 'codeforces', codeforces: 'codeforces',
    'leetcode.com': 'leetcode', leetcode: 'leetcode',
    'atcoder.jp': 'atcoder', atcoder: 'atcoder',
    'codechef.com': 'codechef', codechef: 'codechef',
    'geeksforgeeks.org': 'gfg', 'practice.geeksforgeeks.org': 'gfg', geeksforgeeks: 'gfg',
    'hackerrank.com': 'hackerrank', hackerrank: 'hackerrank',
    'hackerearth.com': 'hackerearth', hackerearth: 'hackerearth',
    'topcoder.com': 'topcoder', topcoder: 'topcoder', 'codeforces-gym': 'codeforces', 'cf-gym': 'codeforces',
    'codingcompetitions.withgoogle.com': 'google', 'kaggle.com': 'kaggle',
    'projecteuler.net': 'projecteuler', 'naukri.com/code360': 'codestudio',
    'toph.co': 'toph', 'codingame.com': 'codingame',
  };
  if (map[s]) return map[s];
  return s.replace(/^www\./, '').replace(/\.(com|org|net|jp|co|io|by)(\/.*)?$/, '').replace(/[^a-z0-9]/g, '');
}

interface ClistObj { id: number; event: string; host: string; href: string; start: string; end: string; duration: number; }

/** CLIST v2 aggregator (many platforms). Needs CLIST_USERNAME + CLIST_API_KEY. */
export async function fetchClist(limit = 200): Promise<UpcomingContest[]> {
  const { enabled, username, apiKey } = config.clist;
  if (!enabled || !username || !apiKey) return [];
  const url = `https://clist.by/api/v2/contest/?upcoming=true&order_by=start&limit=${limit}` +
    `&username=${encodeURIComponent(username)}&api_key=${encodeURIComponent(apiKey)}`;
  try {
    const res = await fetch(url, { headers: UA });
    if (!res.ok) return [];
    const body = (await res.json()) as { objects?: ClistObj[] };
    return (body.objects ?? []).map((c) => ({
      platform: platformKey(c.host),
      contestId: String(c.id),
      name: c.event,
      url: c.href,
      startsAt: new Date(c.start + 'Z').toISOString(),
      durationMin: Math.round((c.duration ?? 0) / 60),
      phase: 'BEFORE',
    }));
  } catch {
    return [];
  }
}

interface CompeteObj { site: string; title: string; startTime: number; duration: number; endTime: number; url: string; }

/** Keyless fallback aggregator (competeapi) — many platforms without an API key. */
export async function fetchCompeteApi(): Promise<UpcomingContest[]> {
  try {
    const res = await fetch('https://competeapi.vercel.app/contests/upcoming/', { headers: UA });
    if (!res.ok) return [];
    const list = (await res.json()) as CompeteObj[];
    const now = Date.now();
    return list
      .filter((c) => c.startTime > now)
      .map((c) => ({
        platform: platformKey(c.site),
        contestId: shortId(c.url || c.title + c.startTime),
        name: c.title,
        url: c.url,
        startsAt: new Date(c.startTime).toISOString(),
        durationMin: c.duration ? Math.round(c.duration / 60000) : null,
        phase: 'BEFORE',
      }))
      .filter((c) => !Number.isNaN(new Date(c.startsAt).getTime()));
  } catch {
    return [];
  }
}

interface HiveObj { title: string; url: string; startTime: string; endTime: string; duration: number; platform?: string; }

/** Keyless aggregator (contest-hive) — broad coverage: AtCoder, CodeChef, Codeforces, HackerEarth,
 *  HackerRank, LeetCode, Toph, and more, without an API key. */
export async function fetchContestHive(): Promise<UpcomingContest[]> {
  try {
    const res = await fetch('https://contest-hive.vercel.app/api/all', { headers: UA });
    if (!res.ok) return [];
    const body = (await res.json()) as { data?: Record<string, HiveObj[]> };
    const data = body.data ?? (body as unknown as Record<string, HiveObj[]>);
    const now = Date.now();
    const out: UpcomingContest[] = [];
    for (const [site, arr] of Object.entries(data)) {
      if (!Array.isArray(arr)) continue;
      for (const c of arr) {
        const start = new Date(c.startTime).getTime();
        if (Number.isNaN(start) || start <= now) continue;
        out.push({
          platform: platformKey(c.platform || site), contestId: shortId(c.url || c.title + c.startTime),
          name: c.title, url: c.url, startsAt: new Date(c.startTime).toISOString(),
          durationMin: c.duration ? Math.round(c.duration / 60) : null, phase: 'BEFORE',
        });
      }
    }
    return out;
  } catch { return []; }
}

/** All aggregator contests (CLIST if configured + keyless sources), merged and deduped. */
export async function fetchAggregatedContests(): Promise<UpcomingContest[]> {
  const [clist, hive, free] = await Promise.all([fetchClist(), fetchContestHive(), fetchCompeteApi()]);
  const seen = new Set<string>();
  const merged: UpcomingContest[] = [];
  for (const c of [...clist, ...hive, ...free]) {
    const key = c.platform + '|' + new Date(c.startsAt).toISOString().slice(0, 16);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(c);
  }
  return merged;
}
